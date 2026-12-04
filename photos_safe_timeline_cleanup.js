/**
 * ULTRA-SAFE, FAST TIMELINE CLEANUP (Main Chronological Grid ONLY — ZERO /search/ OCR bugs!).
 *
 * SAFETY INVARIANTS (HARD-ENFORCED):
 * 1. ONLY runs on https://photos.google.com/ main chronological timeline.
 * 2. ONLY clicks day-header checkboxes whose aria-label EXPLICITLY contains a 4-digit year <= maxYear (default 2024).
 *    - Current year headers without a 4-digit year (e.g. "20 thg 11", "Hôm nay") are ALWAYS REJECTED.
 *    - Any year >= 2025 is ALWAYS REJECTED.
 * 3. PRE-TRASH DOUBLE-GUARD ASSERTION: Before clicking Move to Trash, inspects EVERY SINGLE
 *    checked checkbox (aria-checked="true") on the page. If EVEN ONE checked item lacks an explicit
 *    4-digit year <= maxYear, ABORTS IMMEDIATELY without clicking Trash!
 * 4. ONLY moves to Google Photos Trash (60-day recoverable). NEVER empties Trash.
 *
 * Usage:
 *   node photos_safe_timeline_cleanup.js <profileDir> [maxYear=2024] [maxRounds=1]
 */
const fs = require('node:fs');
const path = require('node:path');

const pause = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const profileDir = process.argv[2];
  const maxYear = Number(process.argv[3]) || 2024;
  const maxRounds = Math.max(1, Number(process.argv[4]) || 1);

  if (!Number.isInteger(maxYear) || maxYear < 2010 || maxYear > 2024) {
    throw new Error(`unsafe_max_year: Chi cho phep maxYear trong khoang 2010..2024 (nhan duoc: ${maxYear})`);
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
    await pause(4500);

    // Helper: inspect visible day-header checkboxes & scroll position
    const inspectExpr = `((maxYear) => {
      const href = location.href;
      const main = document.querySelector('[role="main"], main') || document.body;
      const candidates = [main, ...main.querySelectorAll('*')].filter(
        e => e.clientHeight > 100 && e.scrollHeight > e.clientHeight + 5 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)
      );
      const scroller = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0] || document.scrollingElement;
      const cbs = [...main.querySelectorAll('[role="checkbox"]')];
      const dayCbs = cbs.filter(c => {
        const lbl = (c.getAttribute('aria-label') || '').toLowerCase();
        return lbl.includes('chọn tất cả') || lbl.includes('select all');
      });
      const visibleYears = [];
      const eligibleLabels = [];
      for (const cb of dayCbs) {
        const lbl = cb.getAttribute('aria-label') || '';
        const m = lbl.match(/\\b(20\\d{2})\\b/);
        if (m) {
          const yr = parseInt(m[1], 10);
          visibleYears.push(yr);
          if (yr <= maxYear && cb.getAttribute('aria-checked') === 'false') {
            eligibleLabels.push(lbl);
          }
        }
      }
      const bottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 20;
      return {
        href,
        top: Math.round(scroller.scrollTop),
        height: Math.round(scroller.scrollHeight),
        viewport: Math.round(scroller.clientHeight),
        bottom,
        visibleYears: [...new Set(visibleYears)],
        eligibleCount: eligibleLabels.length,
        sampleEligible: eligibleLabels.slice(0, 5)
      };
    })(${maxYear})`;

    // Phase A: Fast-seek down the chronological timeline until we reach <= maxYear
    let foundEligible = false;
    for (let seek = 0; seek < 180; seek++) {
      const r = await call('Runtime.evaluate', { expression: inspectExpr, returnByValue: true }, sessionId);
      const st = r?.result?.value || {};
      if (!/^https:\/\/photos\.google\.com\/(?:u\/\d+\/)?(?:photos\/?)?$/.test(String(st.href || ''))) {
        throw new Error(`unexpected_url:${st.href}`);
      }
      if (st.eligibleCount > 0) {
        foundEligible = true;
        process.stdout.write(JSON.stringify({ event: 'reached_target_year', seek_step: seek, top: st.top, visible_years: st.visibleYears, sample: st.sampleEligible }) + '\n');
        break;
      }
      if (st.bottom) {
        process.stdout.write(JSON.stringify({ event: 'timeline_bottom_reached', message: `Khong con anh/video nao <= ${maxYear}` }) + '\n');
        break;
      }
      // Big jump while still in 2026, fine jump in 2025 so zero late-2024 days are skipped
      const has2025 = (st.visibleYears || []).includes(2025);
      const jumpPx = has2025 ? 1200 : 25000;
      await call('Runtime.evaluate', {
        expression: `(() => {
          const main = document.querySelector('[role="main"], main') || document.body;
          const candidates = [main, ...main.querySelectorAll('*')].filter(
            e => e.clientHeight > 100 && e.scrollHeight > e.clientHeight + 5 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)
          );
          const scroller = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0] || document.scrollingElement;
          scroller.scrollBy({ top: ${jumpPx}, behavior: 'instant' });
        })()`
      }, sessionId);
      await pause(650);
    }

    if (!foundEligible) {
      process.stdout.write(JSON.stringify({ event: 'complete', max_year: maxYear, total_trashed: 0, rounds: 0 }) + '\n');
      return;
    }

    // Phase B: Safe Batch Trashing with Strict Double-Guard Verification
    for (let round = 1; round <= maxRounds; round++) {
      // Select up to 5 eligible day-headers (ONLY explicit 4-digit year <= maxYear)
      const selRes = await call('Runtime.evaluate', {
        expression: `((maxYear) => {
          const main = document.querySelector('[role="main"], main') || document.body;
          const dayCbs = [...main.querySelectorAll('[role="checkbox"][aria-checked="false"]')].filter(c => {
            const lbl = (c.getAttribute('aria-label') || '');
            const lower = lbl.toLowerCase();
            if (!(lower.includes('chọn tất cả') || lower.includes('select all'))) return false;
            const m = lbl.match(/\\b(20\\d{2})\\b/);
            if (!m) return false;
            const yr = parseInt(m[1], 10);
            return yr >= 2010 && yr <= maxYear;
          });
          const pickedLabels = [];
          for (const cb of dayCbs.slice(0, 5)) {
            cb.click();
            pickedLabels.push(cb.getAttribute('aria-label') || '');
          }
          return { pickedCount: pickedLabels.length, pickedLabels };
        })(${maxYear})`,
        returnByValue: true
      }, sessionId);
      const sel = selRes?.result?.value || {};

      if (!sel.pickedCount) {
        // Scroll down a bit to load next <= maxYear days
        const stAfter = await call('Runtime.evaluate', {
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
        if (stAfter?.result?.value?.bottom) {
          process.stdout.write(JSON.stringify({ event: 'timeline_clean', max_year: maxYear, total_trashed: totalTrashed, rounds: roundsDone }) + '\n');
          break;
        }
        await pause(1200);
        continue;
      }

      await pause(800);

      // DOUBLE-GUARD PRE-TRASH ASSERTION: Inspect EVERY checked checkbox on screen!
      const guardRes = await call('Runtime.evaluate', {
        expression: `((maxYear) => {
          const main = document.querySelector('[role="main"], main') || document.body;
          const checked = [...main.querySelectorAll('[role="checkbox"][aria-checked="true"]')];
          const violations = [];
          for (const cb of checked) {
            const lbl = cb.getAttribute('aria-label') || '';
            const m = lbl.match(/\\b(20\\d{2})\\b/);
            if (!m) {
              // Item or day without explicit 4-digit year -> could be current year (2026)!
              violations.push(lbl || '(no_label)');
              continue;
            }
            const yr = parseInt(m[1], 10);
            if (yr > maxYear) {
              violations.push(lbl);
            }
          }
          const bodyHead = (document.body.innerText || '').slice(0, 350);
          const mSel = bodyHead.match(/(?:đã chọn\\s*(\\d+)|(\\d+)\\s*selected)/i);
          const selectedCount = mSel ? parseInt(mSel[1] || mSel[2], 10) : checked.length;
          return { checkedDomCount: checked.length, selectedCount, violations: violations.slice(0, 10) };
        })(${maxYear})`,
        returnByValue: true
      }, sessionId);
      const guard = guardRes?.result?.value || {};

      if ((guard.violations || []).length > 0) {
        // ABORT SAFETY TRIGGERED! Clear selection and exit immediately!
        await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
        throw new Error(`SAFETY_ABORT_VIOLATION: Phat hien muc khong hop le (> ${maxYear} hoac thieu nam): ${JSON.stringify(guard.violations.slice(0, 3))}`);
      }

      // Safe to click Move to Trash!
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

      // Confirm Move to Trash dialog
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
          verified_days: sel.pickedLabels
        }) + '\n');
        await pause(3000);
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
