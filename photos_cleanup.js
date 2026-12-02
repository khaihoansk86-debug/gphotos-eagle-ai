/**
 * Safe, Checkpointed Google Photos Fast Cleanup Engine (Move to Trash ONLY — 60-day recoverable).
 * NEVER empties Trash permanently.
 *
 * Input (stdin JSON):
 *   { "items": [{"id": "...", "photo_url": "https://photos.google.com/photo/...", "label": "..."}], "delay_ms": 900 }
 * Output (stdout JSONL):
 *   {"event":"progress","done":1,"total":50,"trashed":1,"failed":0,"id":"...","ok":true,"reason":"trashed"}
 */
const fs = require('node:fs');
const path = require('node:path');

const pause = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const profileDir = process.argv[2];
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  const items = Array.isArray(payload.items) ? payload.items : [];
  const delayMs = Math.max(400, Number(payload.delay_ms) || 800);

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  if (!fs.existsSync(portFile)) {
    throw new Error('chrome_not_open: Hay nap kho ngam (headless) hoac mo Chrome truoc khi don kho.');
  }
  const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  const ws = new WebSocket(`ws://127.0.0.1:${Number(lines[0])}${lines[1]}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('chrome_not_open: Khong ket noi duoc Chrome bridge.'));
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
  let trashed = 0;
  let failed = 0;
  let done = 0;

  try {
    const created = await call('Target.createTarget', { url: 'about:blank', background: false });
    targetId = created.targetId;
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.enable', {}, sessionId);

    for (const it of items) {
      let ok = false;
      let reason = '';
      try {
        await call('Page.navigate', { url: it.photo_url }, sessionId);
        await pause(1800);

        // Verify we are on photos.google.com and not logged out / 404
        const checkRes = await call('Runtime.evaluate', {
          expression: `(() => ({
            href: location.href,
            notFound: /404|không tìm thấy|can't find|not found/i.test(document.body.innerText.slice(0, 600))
          }))()`,
          returnByValue: true
        }, sessionId);
        const st = checkRes?.result?.value || {};
        if (!String(st.href || '').startsWith('https://photos.google.com/')) {
          throw new Error('session_expired');
        }
        if (st.notFound) {
          ok = true;
          reason = 'already_missing';
        } else {
          // Click Move to Trash icon button (Vietnamese & English ARIA labels)
          const clickRes = await call('Runtime.evaluate', {
            expression: `(() => {
              const btns = [...document.querySelectorAll('button, [role="button"]')];
              const trashBtn = btns.find(b => {
                const lbl = (b.getAttribute('aria-label') || b.getAttribute('data-tooltip') || b.title || '').toLowerCase();
                return lbl.includes('chuyển vào thùng rác') || lbl.includes('move to trash') || lbl === 'xóa' || lbl === 'delete';
              });
              if (!trashBtn) return { clicked: false };
              trashBtn.click();
              return { clicked: true, label: trashBtn.getAttribute('aria-label') || '' };
            })()`,
            returnByValue: true
          }, sessionId);

          if (!clickRes?.result?.value?.clicked) {
            // Fallback: Google Photos native shortcut '#' (Shift+3) moves current photo to trash
            await call('Input.dispatchKeyEvent', { type: 'keyDown', key: '#', text: '#', windowsVirtualKeyCode: 51, modifiers: 8 }, sessionId);
            await call('Input.dispatchKeyEvent', { type: 'keyUp', key: '#', windowsVirtualKeyCode: 51, modifiers: 8 }, sessionId);
          }

          await pause(750);

          // Confirm "Move to trash" / "Chuyển vào thùng rác" modal dialog
          const confirmRes = await call('Runtime.evaluate', {
            expression: `(() => {
              const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')];
              for (const d of dialogs) {
                const btns = [...d.querySelectorAll('button, [role="button"]')];
                const okBtn = btns.find(b => {
                  const t = (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase();
                  return t.includes('chuyển vào thùng rác') || t.includes('move to trash') || t === 'xóa' || t === 'delete';
                });
                if (okBtn) {
                  okBtn.click();
                  return { confirmed: true, text: okBtn.innerText.trim() };
                }
              }
              return { confirmed: false };
            })()`,
            returnByValue: true
          }, sessionId);

          if (confirmRes?.result?.value?.confirmed) {
            await pause(delayMs);
            ok = true;
            reason = 'trashed';
          } else {
            reason = 'confirm_button_not_found';
          }
        }
      } catch (e) {
        reason = String(e.message || e).slice(0, 120);
        if (reason.includes('session_expired')) {
          failed++;
          done++;
          process.stdout.write(JSON.stringify({ event: 'progress', done, total: items.length, trashed, failed, id: it.id, ok: false, reason }) + '\n');
          break;
        }
      }

      if (ok) trashed++; else failed++;
      done++;
      process.stdout.write(JSON.stringify({ event: 'progress', done, total: items.length, trashed, failed, id: it.id, ok, reason }) + '\n');
    }
  } finally {
    if (targetId) {
      await call('Target.closeTarget', { targetId }).catch(() => {});
    }
    ws.close();
  }

  process.stdout.write(JSON.stringify({ event: 'complete', done, total: items.length, trashed, failed }) + '\n');
}

main().catch(err => {
  process.stderr.write(String(err.message || err) + '\n');
  process.exit(1);
});
