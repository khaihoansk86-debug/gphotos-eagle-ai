/**
 * REAL-UI VISUAL POST-ACTION AUDIT (Hậu Kiểm Bằng Mắt AI Vision Trên Giao Diện Thực).
 * Captures real Chromium screenshots (`Page.captureScreenshot`) of:
 *   1. https://photos.google.com/trash (top & bottom)
 *   2. https://photos.google.com/      (top & bottom)
 * Saves JPEGs to v2/data/audit_screenshots/ so the AI Agent can visually inspect
 * the actual rendered Google Photos UI instead of blindly trusting DOM text!
 *
 * Usage:
 *   node photos_visual_audit.js <profileDir>
 */
const fs = require('node:fs');
const path = require('node:path');
const { waitForPhotosSettled } = require('./photos_load_guard');

const pause = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const profileDir = process.argv[2];
  const outDir = path.join(__dirname, 'v2', 'data', 'audit_screenshots');
  fs.mkdirSync(outDir, { recursive: true });

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  if (!fs.existsSync(portFile)) throw new Error('chrome_not_open');
  const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  const ws = new WebSocket(`ws://127.0.0.1:${Number(lines[0])}${lines[1]}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('chrome_not_open'));
  });

  let seq = 0;
  const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    const p = pending.get(m.id);
    if (p) {
      pending.delete(m.id);
      clearTimeout(p.timer);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  };

  const call = (method, params = {}, sessionId, timeoutMs = 25000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout:${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });

  let targetId = null;
  const shots = {};

  async function snap(sessionId, name) {
    const { data } = await call('Page.captureScreenshot', { format: 'jpeg', quality: 82 }, sessionId);
    const file = path.join(outDir, `${name}.jpg`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    shots[name] = file;
  }

  async function scrollToBottom(sessionId) {
    await call('Runtime.evaluate', {
      expression: `(() => {
        const main = document.querySelector('[role="main"], main') || document.body;
        const candidates = [main, ...main.querySelectorAll('*')].filter(
          e => e.clientHeight > 100 && e.scrollHeight > e.clientHeight + 5 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)
        );
        const scroller = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0] || document.scrollingElement;
        scroller.scrollTop = scroller.scrollHeight;
      })()`
    }, sessionId);
  }

  try {
    const created = await call('Target.createTarget', { url: 'https://photos.google.com/trash', background: false });
    targetId = created.targetId;
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.enable', {}, sessionId);
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false }, sessionId);

    // 1. Trash top & bottom (wait for real network/DOM settle, never snap mid-loading!)
    await waitForPhotosSettled(call, sessionId, { minWaitMs: 2500, maxWaitMs: 16000 });
    await snap(sessionId, 'trash_top');
    await scrollToBottom(sessionId);
    await waitForPhotosSettled(call, sessionId, { minWaitMs: 1500, maxWaitMs: 12000 });
    await snap(sessionId, 'trash_bottom');

    // 2. Main Library top & bottom
    await call('Page.navigate', { url: 'https://photos.google.com/' }, sessionId);
    await waitForPhotosSettled(call, sessionId, { minWaitMs: 2800, maxWaitMs: 16000 });
    await snap(sessionId, 'library_top');
    await scrollToBottom(sessionId);
    await waitForPhotosSettled(call, sessionId, { minWaitMs: 1500, maxWaitMs: 12000 });
    await snap(sessionId, 'library_bottom');
  } finally {
    if (targetId) await call('Target.closeTarget', { targetId }).catch(() => {});
    ws.close();
  }

  console.log(JSON.stringify({ status: 'screenshots_ready', captured_at: new Date().toISOString(), screenshots: shots }, null, 2));
}

main().catch(err => {
  console.error(JSON.stringify({ status: 'error', error: String(err.message || err) }));
  process.exit(1);
});
