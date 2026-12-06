/**
 * SAFE RESTORE-ONLY Google Photos Trash Recovery Engine.
 * Opens https://photos.google.com/trash, selects items in batches, and ONLY clicks
 * "Khôi phục" / "Restore". Strictly blocks any Delete/Empty button.
 *
 * Usage:
 *   node photos_restore_trash.js <profileDir> [maxRounds=250] [fromDate] [toDate]
 *   fromDate / toDate examples:
 *     - Full Trash: omit both
 *     - By Year:    2024  (or 2023 2024)
 *     - By Month:   2024-04  (or 2024-04 2024-06)
 *     - By Day:     2024-04-15  (or 2024-04-15 2024-04-20)
 */
const fs = require('node:fs');
const path = require('node:path');
const { waitForPhotosSettled, writeLiveStatus, appendActivityLog } = require('./photos_load_guard');

const pause = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const profileDir = process.argv[2];
  const maxRounds = Math.max(1, Number(process.argv[3]) || 250);
  // Supports either Year range (e.g. "2023" "2024") OR exact Date range (e.g. "2024-08-01" "2024-08-31" or single day "2024-08-15" "2024-08-15")
  const rawFrom = process.argv[4] ? String(process.argv[4]).trim() : '';
  const rawTo = process.argv[5] ? String(process.argv[5]).trim() : rawFrom;
  const fromDate = /^\d{4}$/.test(rawFrom) ? `${rawFrom}-01-01` : (/^\d{4}-\d{2}$/.test(rawFrom) ? `${rawFrom}-01` : rawFrom);
  const toDate = /^\d{4}$/.test(rawTo) ? `${rawTo}-12-31` : (/^\d{4}-\d{2}$/.test(rawTo) ? `${rawTo}-31` : rawTo);
  const hasFilter = Boolean(fromDate && toDate);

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
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false }, sessionId);
    await waitForPhotosSettled(call, sessionId, { minWaitMs: 3000, maxWaitMs: 25000 });

    let consecutiveReloads = 0;

    const scopeDesc = hasFilter ? `Khoảng ${fromDate} → ${toDate}` : 'Toàn bộ Thùng rác';
    appendActivityLog('restore_trash', `Bắt đầu khôi phục Thùng rác (${scopeDesc})`, 'Kiểm tra 4 tín hiệu trống + chờ tải DOM thật');
    writeLiveStatus('live_restore_trash.json', { status: 'running', round: 0, total_restored: 0, scope: scopeDesc });

    let consecutiveTimeouts = 0;
    for (let round = 1; round <= maxRounds; round++) {
      try {
      const stRes = await call('Runtime.evaluate', {
        expression: `(() => {
          const href = location.href;
          const main = document.querySelector('[role="main"], main') || document.body;
          const cbs = [...main.querySelectorAll('[role="checkbox"]')];
          const media = [...main.querySelectorAll('a[href*="/trash/"], div[style*="background-image"], img')];
          const emptyBtn = [...document.querySelectorAll('button, [role="button"]')].find(b =>
            b.offsetParent !== null && /dọn sạch thùng rác|empty trash/i.test((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || ''))
          );
          const text = (main.innerText || '').slice(0, 800);
          const hasTrashHeader = /thùng rác|trash/i.test(text);
          const emptyText = /thùng rác trống|nothing in trash|không có mục nào trong thùng rác|không có mục nào/i.test(text);
          return {
            href,
            checkboxes: cbs.length,
            mediaCount: media.length,
            hasEmptyTrashBtn: Boolean(emptyBtn),
            hasTrashHeader,
            emptyText
          };
        })()`,
        returnByValue: true
      }, sessionId);
      const st = stRes?.result?.value || {};

      if (!String(st.href || '').startsWith('https://photos.google.com/trash')) {
        throw new Error(`unexpected_url:${st.href}`);
      }

      // STRICT 3-SIGNAL EMPTY CHECK: never exit early just because checkboxes===0 during DOM re-render!
      if (st.emptyText && st.checkboxes === 0 && !st.hasEmptyTrashBtn) {
        process.stdout.write(JSON.stringify({ event: 'trash_empty', total_restored: totalRestored, rounds: roundsDone, verified_signals: st }) + '\n');
        writeLiveStatus('live_restore_trash.json', { status: 'done', event: 'trash_empty', round: roundsDone, total_restored: totalRestored });
        appendActivityLog('restore_trash', `Khôi phục Thùng rác hoàn tất (${totalRestored.toLocaleString('en-US')} mục)`, `Đã qua ${roundsDone} vòng · Chờ hậu kiểm Vision giao diện thực`);
        break;
      }

      if (st.checkboxes === 0) {
        consecutiveReloads++;
        process.stdout.write(JSON.stringify({ event: 'waiting_trash_reload', round, attempt: consecutiveReloads, state: st }) + '\n');
        if (consecutiveReloads >= 3 && st.hasTrashHeader && !st.hasEmptyTrashBtn) {
          process.stdout.write(JSON.stringify({ event: 'trash_empty_after_reloads', total_restored: totalRestored, rounds: roundsDone, verified_signals: st }) + '\n');
          writeLiveStatus('live_restore_trash.json', { status: 'done', event: 'trash_empty_after_reloads', round: roundsDone, total_restored: totalRestored });
          appendActivityLog('restore_trash', `Thùng rác đã trống sau 3 lần tải lại (${totalRestored.toLocaleString('en-US')} mục)`, `Đã qua ${roundsDone} vòng · Mất nút Dọn sạch thùng rác`);
          break;
        }
        if (consecutiveReloads >= 5) {
          throw new Error(`trash_page_failed_to_load:${JSON.stringify(st)}`);
        }
        await pause(2500);
        await call('Page.navigate', { url: trashUrl }, sessionId);
        await waitForPhotosSettled(call, sessionId, { minWaitMs: 3000, maxWaitMs: 25000 });
        continue;
      }
      consecutiveReloads = 0;

      // TURBO SHIFT+CLICK SELECTION (when restoring Full Trash: selects ~300-450 items in ONE click = 7x-8x faster!)
      let sel = { clicked: 0, selectedCount: 0, totalVisibleCbs: 0, turbo: false };
      if (!hasFilter) {
        const firstRes = await call('Runtime.evaluate', {
          expression: `(() => {
            const main = document.querySelector('[role="main"], main') || document.body;
            const cbs = [...main.querySelectorAll('[role="checkbox"][aria-checked="false"]')];
            if (!cbs.length) return { ok: false };
            cbs[0].click();
            return { ok: true, initialCount: cbs.length };
          })()`,
          returnByValue: true
        }, sessionId);

        if (firstRes?.result?.value?.ok) {
          await pause(350);
          // Scroll down 4 smooth steps (~100-180 items, keeping first item anchored for reliable Shift+Click)
          for (let s = 0; s < 4; s++) {
            const atBottom = await call('Runtime.evaluate', {
              expression: `(() => {
                const main = document.querySelector('[role="main"], main') || document.body;
                const candidates = [main, ...main.querySelectorAll('*')].filter(
                  e => e.clientHeight > 100 && e.scrollHeight > e.clientHeight + 5 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)
                );
                const scroller = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0] || document.scrollingElement;
                const bottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 25;
                if (!bottom) scroller.scrollBy({ top: Math.max(380, Math.round(scroller.clientHeight * 0.72)), behavior: 'instant' });
                return bottom;
              })()`,
              returnByValue: true
            }, sessionId);
            await pause(450);
            if (atBottom?.result?.value) break;
          }
          await waitForPhotosSettled(call, sessionId, { minWaitMs: 500, maxWaitMs: 8000 });

          // Find the last visible unchecked checkbox in viewport and send a real Shift+Click via CDP
          const targetBox = await call('Runtime.evaluate', {
            expression: `(() => {
              const main = document.querySelector('[role="main"], main') || document.body;
              const cbs = [...main.querySelectorAll('[role="checkbox"][aria-checked="false"]')].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 4 && r.height > 4 && r.top >= 80 && r.bottom <= window.innerHeight - 10;
              });
              if (!cbs.length) return null;
              const last = cbs[cbs.length - 1];
              const r = last.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
            returnByValue: true
          }, sessionId);
          const pt = targetBox?.result?.value;
          if (pt) {
            await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, modifiers: 8 }, sessionId);
            await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1, modifiers: 8 }, sessionId);
            await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1, modifiers: 8 }, sessionId);
            await pause(700);
          }

          const cntRes = await call('Runtime.evaluate', {
            expression: `(() => {
              const bodyHead = (document.body.innerText || '').slice(0, 450);
              const m = bodyHead.match(/(?:đã chọn\\s*([\\d.,]+)|([\\d.,]+)\\s*selected)/i);
              const parsed = m ? parseInt(String(m[1] || m[2]).replace(/[.,]/g, ''), 10) : 0;
              return { selectedCount: parsed };
            })()`,
            returnByValue: true
          }, sessionId);
          const turboCount = cntRes?.result?.value?.selectedCount || 0;
          if (turboCount >= 2) {
            sel = { clicked: turboCount, selectedCount: turboCount, totalVisibleCbs: turboCount, turbo: true };
          }
        }
      }

      // Fallback / Filtered selection (Year, Month, or exact Day range YYYY-MM-DD..YYYY-MM-DD)
      if (!sel.clicked) {
      const selRes = await call('Runtime.evaluate', {
        expression: `((fromD, toD) => {
          const main = document.querySelector('[role="main"], main') || document.body;
          const cbs = [...main.querySelectorAll('[role="checkbox"][aria-checked="false"]')];
          const EN_MONTHS = { jan:'01', feb:'02', mar:'03', apr:'04', may:'05', jun:'06', jul:'07', aug:'08', sep:'09', oct:'10', nov:'11', dec:'12' };
          const parseIso = (lbl) => {
            const m = lbl.match(/(\\d{1,2})\\s+thg\\s+(\\d{1,2}),\\s*(20\\d{2})/i);
            if (m) {
              return m[3] + '-' + String(parseInt(m[2], 10)).padStart(2, '0') + '-' + String(parseInt(m[1], 10)).padStart(2, '0');
            }
            const mEn1 = lbl.match(/\\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+(\\d{1,2}),\\s*(20\\d{2})/i);
            if (mEn1) {
              return mEn1[3] + '-' + EN_MONTHS[mEn1[1].slice(0, 3).toLowerCase()] + '-' + String(parseInt(mEn1[2], 10)).padStart(2, '0');
            }
            const mEn2 = lbl.match(/(\\d{1,2})\\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+(20\\d{2})/i);
            if (mEn2) {
              return mEn2[3] + '-' + EN_MONTHS[mEn2[2].slice(0, 3).toLowerCase()] + '-' + String(parseInt(mEn2[1], 10)).padStart(2, '0');
            }
            const m2 = lbl.match(/\\b(20\\d{2})\\b/);
            return m2 ? (m2[1] + '-06-15') : '';
          };
          const pool = (fromD && toD) ? cbs.filter(c => {
            const iso = parseIso(c.getAttribute('aria-label') || '');
            return iso && iso >= fromD && iso <= toD;
          }) : cbs;
          let clicked = 0;
          for (const cb of pool.slice(0, 60)) {
            try { cb.click(); clicked++; } catch {}
          }
          const bodyHead = (document.body.innerText || '').slice(0, 350);
          const m = bodyHead.match(/(?:đã chọn\\s*([\\d.,]+)|([\\d.,]+)\\s*selected)/i);
          const selectedCount = m ? parseInt(String(m[1] || m[2]).replace(/[.,]/g, ''), 10) : clicked;
          return { clicked, selectedCount, totalVisibleCbs: cbs.length };
        })(${JSON.stringify(fromDate)}, ${JSON.stringify(toDate)})`,
        returnByValue: true
      }, sessionId);
      sel = selRes?.result?.value || {};
      }
      if (!sel.clicked) {
        if (hasFilter) {
          // Scroll down Trash grid to find older items (2015..2021)
          const scrolled = await call('Runtime.evaluate', {
            expression: `(() => {
              const main = document.querySelector('[role="main"], main') || document.body;
              const candidates = [main, ...main.querySelectorAll('*')].filter(
                e => e.clientHeight > 100 && e.scrollHeight > e.clientHeight + 5 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)
              );
              const scroller = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0] || document.scrollingElement;
              const bottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 20;
              const step = Math.max(360, Math.round(scroller.clientHeight * 0.65));
              if (!bottom) scroller.scrollBy({ top: step, behavior: 'instant' });
              return { bottom };
            })()`,
            returnByValue: true
          }, sessionId);
          if (scrolled?.result?.value?.bottom) {
            process.stdout.write(JSON.stringify({ event: 'trash_filter_done', total_restored: totalRestored, rounds: roundsDone }) + '\n');
            break;
          }
          await waitForPhotosSettled(call, sessionId, { minWaitMs: 900, maxWaitMs: 12000 });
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
            if (b.offsetParent === null) return false;
            const lbl = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-tooltip') || '')).toLowerCase();
            if (lbl.includes('xóa') || lbl.includes('xoá') || lbl.includes('delete') || lbl.includes('empty') || lbl.includes('dọn')) return false;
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
      writeLiveStatus('live_restore_trash.json', { status: 'running', event: 'batch_restored', round, batch_count: batchCount, total_restored: totalRestored });
      if (roundsDone === 1 || roundsDone % 5 === 0) {
        appendActivityLog('restore_trash', `Đang khôi phục Thùng rác — Vòng ${round}`, `Đã kéo thực tế ${totalRestored.toLocaleString('en-US')} mục (+${batchCount} mục vừa xong)`);
      }
      // Wait for Google Photos to finish restoring (spinner/toast gone + DOM stable) before next round
      await waitForPhotosSettled(call, sessionId, { minWaitMs: 2200, maxWaitMs: 18000 });
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
      await pause(350);
      if (!hasFilter) {
        await call('Runtime.evaluate', {
          expression: `(() => {
            const main = document.querySelector('[role="main"], main') || document.body;
            const candidates = [main, ...main.querySelectorAll('*')].filter(
              e => e.clientHeight > 100 && e.scrollHeight > e.clientHeight + 5 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)
            );
            const scroller = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0] || document.scrollingElement;
            scroller.scrollTop = 0;
          })()`
        }, sessionId).catch(() => {});
        await pause(450);
      }
      consecutiveTimeouts = 0;
      } catch (roundErr) {
        if (/timeout/i.test(String(roundErr.message || roundErr)) && consecutiveTimeouts < 3) {
          consecutiveTimeouts++;
          process.stdout.write(JSON.stringify({ event: 'round_timeout_recover', round, attempt: consecutiveTimeouts }) + '\n');
          await call('Page.navigate', { url: trashUrl }, sessionId).catch(() => {});
          await waitForPhotosSettled(call, sessionId, { minWaitMs: 3000, maxWaitMs: 25000 });
          continue;
        }
        throw roundErr;
      }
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
