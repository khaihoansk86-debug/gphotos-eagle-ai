/**
 * SAFE RESTORE-ONLY Google Photos Trash Recovery Engine.
 * Opens https://photos.google.com/trash, selects items in batches, and ONLY clicks
 * "Khôi phục" / "Restore". Strictly blocks any Delete/Empty button.
 *
 * Usage:
 *   node photos_restore_trash.js <profileDir> [maxRounds=120]
 */
const fs = require('node:fs');
const path = require('node:path');

const pause = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const profileDir = process.argv[2];
  const maxRounds = Math.max(1, Number(process.argv[3]) || 120);
  const filterMinYear = process.argv[4] ? Number(process.argv[4]) : null;
  const filterMaxYear = process.argv[5] ? Number(process.argv[5]) : null;

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  if (!fs.existsSync(portFile)) {
    throw new Error('chrome_not_open: DevToolsActivePort not found');
  }
  const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  const ws = new WebSocket(`ws://127.0.0.1:${Number(lines[0])}${lines[1]}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('chrome_not_open: WebSocket failed'));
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

  const call = (method, params = {}, sessionId, timeoutMs = 30000) =>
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
  let totalRestored = 0;
  let roundsDone = 0;

  try {
    const trashUrl = 'https://photos.google.com/trash';
    const created = await call('Target.createTarget', { url: trashUrl, background: false });
    targetId = created.targetId;
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.enable', {}, sessionId);
    await pause(4500);

    for (let round = 1; round <= maxRounds; round++) {
      const stRes = await call('Runtime.evaluate', {
        expression: `(() => {
          const href = location.href;
          const main = document.querySelector('[role="main"], main') || document.body;
          const cbs = [...main.querySelectorAll('[role="checkbox"]')];
          const text = (main.innerText || '').slice(0, 600);
          const empty = /thùng rác trống|nothing in trash|không có mục nào/i.test(text);
          return { href, checkboxes: cbs.length, empty };
        })()`,
        returnByValue: true
      }, sessionId);
      const st = stRes?.result?.value || {};

      if (!String(st.href || '').startsWith('https://photos.google.com/trash')) {
        throw new Error(`unexpected_url:${st.href}`);
      }
      if (st.empty || st.checkboxes === 0) {
        process.stdout.write(JSON.stringify({ event: 'trash_empty', total_restored: totalRestored, rounds: roundsDone }) + '\n');
        break;
      }

      // Select up to 60 unchecked checkboxes in Trash (optionally filtered to [filterMinYear..filterMaxYear])
      const selRes = await call('Runtime.evaluate', {
        expression: `((minY, maxY) => {
          const main = document.querySelector('[role="main"], main') || document.body;
          const cbs = [...main.querySelectorAll('[role="checkbox"][aria-checked="false"]')];
          const pool = (minY && maxY) ? cbs.filter(c => {
            const lbl = c.getAttribute('aria-label') || '';
            const m = lbl.match(/\\b(20\\d{2})\\b/);
            if (!m) return false;
            const yr = parseInt(m[1], 10);
            return yr >= minY && yr <= maxY;
          }) : cbs;
          let clicked = 0;
          for (const cb of pool.slice(0, 60)) {
            try { cb.click(); clicked++; } catch {}
          }
          const bodyHead = (document.body.innerText || '').slice(0, 350);
          const m = bodyHead.match(/(?:đã chọn\\s*(\\d+)|(\\d+)\\s*selected)/i);
          const selectedCount = m ? parseInt(m[1] || m[2], 10) : clicked;
          return { clicked, selectedCount, totalVisibleCbs: cbs.length };
        })(${filterMinYear || 'null'}, ${filterMaxYear || 'null'})`,
        returnByValue: true
      }, sessionId);
      const sel = selRes?.result?.value || {};
      if (!sel.clicked) {
        if (filterMinYear && filterMaxYear) {
          // Scroll down Trash grid to find older items (2015..2021)
          const scrolled = await call('Runtime.evaluate', {
            expression: `(() => {
              const main = document.querySelector('[role="main"], main') || document.body;
              const candidates = [main, ...main.querySelectorAll('*')].filter(
                e => e.clientHeight > 100 && e.scrollHeight > e.clientHeight + 5 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)
              );
              const scroller = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0] || document.scrollingElement;
              const bottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 20;
              if (!bottom) scroller.scrollBy({ top: 1800, behavior: 'instant' });
              return { bottom };
            })()`,
            returnByValue: true
          }, sessionId);
          if (scrolled?.result?.value?.bottom) {
            process.stdout.write(JSON.stringify({ event: 'trash_filter_done', total_restored: totalRestored, rounds: roundsDone }) + '\n');
            break;
          }
          await pause(1200);
          continue;
        }
        await pause(1500);
        await call('Page.navigate', { url: trashUrl }, sessionId);
        await pause(3500);
        continue;
      }

      await pause(800);

      // STRICT RESTORE-ONLY BUTTON CLICK (Explicitly refuses Delete/Empty!)
      const restoreRes = await call('Runtime.evaluate', {
        expression: `(() => {
          const btns = [...document.querySelectorAll('button, [role="button"]')];
          const restoreBtn = btns.find(b => {
            const lbl = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-tooltip') || '')).toLowerCase();
            if (lbl.includes('xóa') || lbl.includes('delete') || lbl.includes('empty') || lbl.includes('dọn')) return false;
            return lbl.includes('khôi phục') || lbl.includes('restore');
          });
          if (!restoreBtn) return { clicked: false };
          restoreBtn.click();
          return { clicked: true, text: (restoreBtn.innerText || restoreBtn.getAttribute('aria-label') || '').trim() };
        })()`,
        returnByValue: true
      }, sessionId);

      if (!restoreRes?.result?.value?.clicked) {
        process.stdout.write(JSON.stringify({ event: 'restore_btn_not_found', round, selected: sel.selectedCount }) + '\n');
        await pause(1500);
        await call('Page.navigate', { url: trashUrl }, sessionId);
        await pause(3500);
        continue;
      }

      await pause(800);

      // If a confirmation dialog pops up for Restore, click ONLY the Restore confirm button
      await call('Runtime.evaluate', {
        expression: `(() => {
          const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')];
          for (const d of dialogs) {
            const btns = [...d.querySelectorAll('button, [role="button"]')];
            const okBtn = btns.find(b => {
              const t = (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase();
              if (t.includes('xóa') || t.includes('delete')) return false;
              return t.includes('khôi phục') || t.includes('restore');
            });
            if (okBtn) { okBtn.click(); return true; }
          }
          return false;
        })()`,
        returnByValue: true
      }, sessionId);

      const batchCount = sel.selectedCount || sel.clicked;
      totalRestored += batchCount;
      roundsDone++;
      process.stdout.write(JSON.stringify({
        event: 'batch_restored', round, batch_count: batchCount, total_restored: totalRestored
      }) + '\n');
      // Wait for Google Photos to finish restoring and clear selection before next round (prevents stale count accumulation)
      await pause(3200);
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
      await pause(400);
    }
  } finally {
    if (targetId) {
      await call('Target.closeTarget', { targetId }).catch(() => {});
    }
    ws.close();
  }

  process.stdout.write(JSON.stringify({ event: 'complete', total_restored: totalRestored, rounds: roundsDone }) + '\n');
}

main().catch(err => {
  console.error(JSON.stringify({ event: 'error', error: String(err.message || err) }));
  process.exit(1);
});
