/**
 * ULTRA-SAFE BOTTOM-UP TIMELINE CLEANUP (Main Chronological Grid ONLY — ZERO /search/ OCR bugs!).
 *
 * WHY BOTTOM-UP + ITEM-LEVEL CHECKBOXES:
 * - Jumps straight to the bottom of https://photos.google.com/ (oldest items: 2015..2024) in 3 seconds!
 * - Selects BOTH day-header checkboxes ("Chọn tất cả...") AND individual photo/video checkboxes
 *   ("Ảnh – ... 2024", "Video – ... 2023") so sparse days with 1-2 items are NEVER missed!
 * - STRICT DOUBLE-GUARD: Every single checked checkbox (aria-checked="true") MUST contain an
 *   explicit 4-digit year 2010..maxYear (default 2024). Any item without a 4-digit year or >=2025
 *   triggers an immediate SAFETY ABORT before clicking Trash.
 * - ONLY moves to Google Photos Trash (60-day recoverable). NEVER empties Trash.
 *
 * Usage:
 *   node photos_safe_timeline_cleanup.js <profileDir> [maxYear=2024] [maxRounds=400]
 */
const fs = require('node:fs');
const path = require('node:path');
const { waitForPhotosSettled, writeLiveStatus, appendActivityLog } = require('./photos_load_guard');

const pause = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const profileDir = process.argv[2];
  const minYear = Number(process.argv[3]) || 2022;
  const maxYear = Number(process.argv[4]) || 2024;
  const maxRounds = Math.max(1, Number(process.argv[5]) || 400);

  if (!Number.isInteger(minYear) || !Number.isInteger(maxYear) || minYear < 2010 || maxYear > 2024 || minYear > maxYear) {
    throw new Error(`unsafe_year_range: Khoang nam khong hop le (${minYear}..${maxYear})`);
  }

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
  let totalTrashed = 0;
  let roundsDone = 0;

  try {
    const created = await call('Target.createTarget', { url: 'https://photos.google.com/', background: false });
    targetId = created.targetId;
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.enable', {}, sessionId);
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false }, sessionId);
    await waitForPhotosSettled(call, sessionId, { minWaitMs: 3000, maxWaitMs: 25000 });

    // Jump straight to the very bottom (oldest photos <= maxYear)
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
    await waitForPhotosSettled(call, sessionId, { minWaitMs: 1800, maxWaitMs: 14000 });

    let emptyScrolls = 0;
    for (let round = 1; round <= maxRounds; round++) {
      // Select eligible checkboxes STRICTLY inside [minYear..maxYear]
      const selRes = await call('Runtime.evaluate', {
        expression: `((minYear, maxYear) => {
          const href = location.href;
          if (!/^https:\\/\\/photos\\.google\\.com\\/(?:u\\/\\d+\\/)?(?:photos\\/?)?$/.test(href)) {
            return { badUrl: href };
          }
          const main = document.querySelector('[role="main"], main') || document.body;
          const allCbs = [...main.querySelectorAll('[role="checkbox"][aria-checked="false"]')];
          const dayEligible = [];
          const itemEligible = [];
          const seenYears = new Set();

          for (const cb of allCbs) {
            const lbl = cb.getAttribute('aria-label') || '';
            const m = lbl.match(/\\b(20\\d{2})\\b/);
            if (!m) continue;
            const yr = parseInt(m[1], 10);
            seenYears.add(yr);
            if (yr < minYear || yr > maxYear) continue;
            const lower = lbl.toLowerCase();
            if (lower.includes('chọn tất cả') || lower.includes('select all')) {
              dayEligible.push({ cb, lbl });
            } else {
              itemEligible.push({ cb, lbl });
            }
          }

          // Prefer day-headers first (faster), else pick up to 40 individual items in [minYear..maxYear]
          const chosen = dayEligible.length > 0 ? dayEligible.slice(0, 6) : itemEligible.slice(0, 40);
          const pickedLabels = [];
          for (const x of chosen) {
            try { x.cb.click(); pickedLabels.push(x.lbl); } catch {}
          }
          return {
            pickedCount: pickedLabels.length,
            usedDayHeaders: dayEligible.length > 0,
            pickedLabels: pickedLabels.slice(0, 6),
            seenYears: [...seenYears].sort()
          };
        })(${minYear}, ${maxYear})`,
        returnByValue: true
      }, sessionId);
      const sel = selRes?.result?.value || {};
      if (sel.badUrl) throw new Error(`unexpected_url:${sel.badUrl}`);

      if (!sel.pickedCount) {
        // Scroll UP slightly to check if more <= maxYear items exist above, or stop once we are firmly in 2025/2026!
        const scrollRes = await call('Runtime.evaluate', {
          expression: `(() => {
            const main = document.querySelector('[role="main"], main') || document.body;
            const candidates = [main, ...main.querySelectorAll('*')].filter(
              e => e.clientHeight > 100 && e.scrollHeight > e.clientHeight + 5 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)
            );
            const scroller = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0] || document.scrollingElement;
            const topBefore = scroller.scrollTop;
            const step = Math.max(360, Math.round(scroller.clientHeight * 0.65));
            scroller.scrollBy({ top: -step, behavior: 'instant' });
            return { topBefore, topAfter: scroller.scrollTop };
          })()`,
          returnByValue: true
        }, sessionId);
        const sc = scrollRes?.result?.value || {};
        emptyScrolls++;
        const onlyNewYears = (sel.seenYears || []).length > 0 && (sel.seenYears || []).every(y => y > maxYear);
        if (onlyNewYears && emptyScrolls >= 3) {
          process.stdout.write(JSON.stringify({ event: 'timeline_clean', max_year: maxYear, total_trashed: totalTrashed, rounds: roundsDone, reached_years: sel.seenYears }) + '\n');
          break;
        }
        if (sc.topAfter === 0 || emptyScrolls >= 15) {
          process.stdout.write(JSON.stringify({ event: 'timeline_clean', max_year: maxYear, total_trashed: totalTrashed, rounds: roundsDone }) + '\n');
          break;
        }
        await waitForPhotosSettled(call, sessionId, { minWaitMs: 900, maxWaitMs: 12000 });
        continue;
      }

      emptyScrolls = 0;
      await pause(800);

      // DOUBLE-GUARD PRE-TRASH ASSERTION: Inspect EVERY SINGLE checked checkbox!
      const guardRes = await call('Runtime.evaluate', {
        expression: `((minYear, maxYear) => {
          const main = document.querySelector('[role="main"], main') || document.body;
          const checked = [...main.querySelectorAll('[role="checkbox"][aria-checked="true"]')];
          const violations = [];
          for (const cb of checked) {
            const lbl = cb.getAttribute('aria-label') || '';
            const m = lbl.match(/\\b(20\\d{2})\\b/);
            if (!m) { violations.push(lbl || '(no_label)'); continue; }
            const yr = parseInt(m[1], 10);
            if (yr < minYear || yr > maxYear) violations.push(lbl);
          }
          const bodyHead = (document.body.innerText || '').slice(0, 350);
          const mSel = bodyHead.match(/(?:đã chọn\\s*(\\d+)|(\\d+)\\s*selected)/i);
          const selectedCount = mSel ? parseInt(mSel[1] || mSel[2], 10) : checked.length;
          return { checkedDomCount: checked.length, selectedCount, violations: violations.slice(0, 10) };
        })(${minYear}, ${maxYear})`,
        returnByValue: true
      }, sessionId);
      const guard = guardRes?.result?.value || {};

      if ((guard.violations || []).length > 0) {
        await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
        throw new Error(`SAFETY_ABORT_VIOLATION: ${JSON.stringify(guard.violations.slice(0, 3))}`);
      }

      // Click Move to Trash
      const trashRes = await call('Runtime.evaluate', {
        expression: `(() => {
          const btns = [...document.querySelectorAll('button, [role="button"]')];
          const trashBtn = btns.find(b => {
            const lbl = (b.getAttribute('aria-label') || b.getAttribute('data-tooltip') || b.title || '').toLowerCase();
            return lbl.includes('chuyển vào thùng rác') || lbl.includes('move to trash') || lbl === 'xóa' || lbl === 'delete';
          });
          if (!trashBtn) return { clicked: false };
          trashBtn.click();
          return { clicked: true };
        })()`,
        returnByValue: true
      }, sessionId);

      if (!trashRes?.result?.value?.clicked) {
        await call('Input.dispatchKeyEvent', { type: 'keyDown', key: '#', text: '#', windowsVirtualKeyCode: 51, modifiers: 8 }, sessionId);
        await call('Input.dispatchKeyEvent', { type: 'keyUp', key: '#', windowsVirtualKeyCode: 51, modifiers: 8 }, sessionId);
      }

      await pause(900);

      // Confirm Move to Trash modal
      const confRes = await call('Runtime.evaluate', {
        expression: `(() => {
          const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')];
          for (const d of dialogs) {
            const btns = [...d.querySelectorAll('button, [role="button"]')];
            const okBtn = btns.find(b => {
              const t = (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase();
              return t.includes('chuyển vào thùng rác') || t.includes('move to trash') || t === 'xóa' || t === 'delete';
            });
            if (okBtn) { okBtn.click(); return { confirmed: true }; }
          }
          return { confirmed: false };
        })()`,
        returnByValue: true
      }, sessionId);

      if (confRes?.result?.value?.confirmed) {
        const cnt = guard.selectedCount || sel.pickedCount;
        totalTrashed += cnt;
        roundsDone++;
        process.stdout.write(JSON.stringify({
          event: 'safe_batch_trashed', round, max_year: maxYear,
          batch_count: cnt, total_trashed: totalTrashed,
          used_day_headers: sel.usedDayHeaders,
          verified_days: sel.pickedLabels
        }) + '\n');
        writeLiveStatus('live_timeline_cleanup.json', { status: 'running', round, total_trashed: totalTrashed, verified_days: sel.pickedLabels });
        if (roundsDone === 1 || roundsDone % 5 === 0) {
          appendActivityLog('timeline_cleanup', `Đang dọn mốc ${minYear}–${maxYear} — Vòng ${round}`, `Đã chuyển ${totalTrashed.toLocaleString('en-US')} mục vào Thùng rác`);
        }
        await waitForPhotosSettled(call, sessionId, { minWaitMs: 2200, maxWaitMs: 16000 });
        // Re-pin to bottom so newly shifted items remain in view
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
        await waitForPhotosSettled(call, sessionId, { minWaitMs: 1000, maxWaitMs: 12000 });
      } else {
        await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
        process.stdout.write(JSON.stringify({ event: 'confirm_missing', round }) + '\n');
        await pause(1200);
      }
    }
  } finally {
    if (targetId) {
      await call('Target.closeTarget', { targetId }).catch(() => {});
    }
    ws.close();
  }

  process.stdout.write(JSON.stringify({ event: 'complete', max_year: maxYear, total_trashed: totalTrashed, rounds: roundsDone }) + '\n');
}

main().catch(err => {
  console.error(JSON.stringify({ event: 'error', error: String(err.message || err) }));
  process.exit(1);
});
