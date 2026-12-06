/**
 * Smart Google Photos Network/DOM Load & Lazy-Render Settling Guard.
 * Detects when Google Photos is still loading, restoring, deleting, or hydrating
 * virtual-scroll thumbnails, and waits until the UI is genuinely settled so fast
 * scrolling or premature actions NEVER skip items or trigger false-empty states.
 */
const fs = require('node:fs');
const path = require('node:path');

const pause = ms => new Promise(r => setTimeout(r, ms));
const DATA_DIR = path.join(__dirname, 'v2', 'data');

function writeLiveStatus(filename, payload) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const target = path.join(DATA_DIR, filename);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ updated_at: new Date().toISOString(), ...payload }, null, 2));
    fs.renameSync(tmp, target);
  } catch {}
}

function appendActivityLog(kind, title, detail = '') {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const logFile = path.join(DATA_DIR, 'activity_log.jsonl');
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const ts = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${pad(now.getDate())}/${pad(now.getMonth() + 1)}`;
    const entry = { ts, iso: now.toISOString(), kind, title, detail };
    fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');
  } catch {}
}

async function waitForPhotosSettled(call, sessionId, opts = {}) {
  const {
    minWaitMs = 900,
    maxWaitMs = 16000,
    pollMs = 650,
    stableChecksNeeded = 2,
  } = opts;

  if (minWaitMs > 0) await pause(minWaitMs);

  const startedAt = Date.now();
  let lastSig = '';
  let stableCount = 0;
  let lastState = {};

  while (Date.now() - startedAt < maxWaitMs) {
    const res = await call('Runtime.evaluate', {
      expression: `(() => {
        const main = document.querySelector('[role="main"], main') || document.body;
        // 1. Check visible progress bars / spinners / aria-busy
        const busyNodes = [...document.querySelectorAll('[role="progressbar"], [aria-busy="true"]')].filter(el => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
        });
        // 2. Check live status toasts ("Đang khôi phục...", "Đang chuyển...", "Restoring...", "Moving...", "Đang tải...")
        const liveText = [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')]
          .map(el => (el.innerText || '').trim())
          .filter(Boolean)
          .join(' | ');
        const busyToast = /đang khôi phục|restoring|đang chuyển|moving to trash|đang xóa|đang xoá|deleting|đang tải|loading/i.test(liveText);

        // 3. Measure rendered grid items & hydrated thumbnails
        const cbs = main.querySelectorAll('[role="checkbox"]').length;
        const bgLoaded = [...main.querySelectorAll('div[style*="background-image"]')].filter(d => {
          const bg = d.style.backgroundImage || '';
          return bg.includes('http') || bg.includes('googleusercontent');
        }).length;
        const imgLoaded = [...main.querySelectorAll('img')].filter(i => i.complete && i.naturalWidth > 0).length;
        const emptyText = /thùng rác trống|nothing in trash|không có mục nào/i.test((main.innerText || '').slice(0, 800));

        return {
          busy: busyNodes.length > 0 || busyToast,
          busyNodes: busyNodes.length,
          busyToast,
          liveText: liveText.slice(0, 140),
          cbs,
          loadedMedia: bgLoaded + imgLoaded,
          emptyText,
          readyState: document.readyState,
        };
      })()`,
      returnByValue: true,
    }, sessionId).catch(() => null);

    const st = res?.result?.value || {};
    lastState = st;

    const sig = `${st.cbs}|${st.loadedMedia}|${st.emptyText}`;
    const hasContentOrEmpty = (st.cbs > 0 && st.loadedMedia > 0) || st.emptyText || (Date.now() - startedAt > 12000);
    if (!st.busy && st.readyState === 'complete' && hasContentOrEmpty) {
      if (sig === lastSig) {
        stableCount++;
        if (stableCount >= stableChecksNeeded) {
          return { settled: true, elapsedMs: Date.now() - startedAt, state: st };
        }
      } else {
        stableCount = 0;
        lastSig = sig;
      }
    } else {
      stableCount = 0;
      lastSig = sig;
    }

    await pause(pollMs);
  }

  return { settled: false, elapsedMs: Date.now() - startedAt, state: lastState };
}

module.exports = { waitForPhotosSettled, writeLiveStatus, appendActivityLog };
