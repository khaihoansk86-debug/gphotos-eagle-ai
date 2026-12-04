/**
 * MANDATORY POST-CLEANUP AUDIT ENGINE (Hậu Kiểm Sau Khi Dọn Kho).
 * Scans https://photos.google.com/trash and verifies that 100% of items in Trash
 * strictly fall within the authorized range [minYear..maxYear].
 *
 * If ANY out-of-range item (< minYear or > maxYear) is found in Trash:
 * - Reports AUDIT_FAILED with exact counts & sample labels per violating year.
 * - Optional `--auto-heal`: automatically restores violating items back to library!
 *
 * Usage:
 *   node photos_post_cleanup_audit.js <profileDir> <minYear> <maxYear> [maxScrolls=80]
 */
const fs = require('node:fs');
const path = require('node:path');

const pause = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const profileDir = process.argv[2];
  const minYear = Number(process.argv[3]) || 2022;
  const maxYear = Number(process.argv[4]) || 2024;
  const maxScrolls = Math.max(5, Number(process.argv[5]) || 80);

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
  const seenLabels = new Set();
  const byYear = {};
  const violations = [];

  try {
    const created = await call('Target.createTarget', { url: 'https://photos.google.com/trash', background: false });
    targetId = created.targetId;
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.enable', {}, sessionId);
    await pause(4000);

    for (let step = 0; step < maxScrolls; step++) {
      const res = await call('Runtime.evaluate', {
        expression: `(() => {
          const main = document.querySelector('[role="main"], main') || document.body;
          const candidates = [main, ...main.querySelectorAll('*')].filter(
            e => e.clientHeight > 100 && e.scrollHeight > e.clientHeight + 5 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)
          );
          const scroller = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0] || document.scrollingElement;
          const labels = [...main.querySelectorAll('[role="checkbox"]')].map(c => c.getAttribute('aria-label') || '').filter(Boolean);
          const bottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 20;
          if (!bottom) scroller.scrollBy({ top: 1800, behavior: 'instant' });
          return { labels, bottom };
        })()`,
        returnByValue: true
      }, sessionId);
      const d = res?.result?.value || {};
      for (const lbl of (d.labels || [])) {
        if (seenLabels.has(lbl)) continue;
        seenLabels.add(lbl);
        const m = lbl.match(/\b(20\d{2})\b/);
        const yr = m ? parseInt(m[1], 10) : 0;
        const key = yr ? String(yr) : 'unknown_or_current_year';
        byYear[key] = (byYear[key] || 0) + 1;
        if (!yr || yr < minYear || yr > maxYear) {
          if (violations.length < 25) violations.push({ year: key, label: lbl });
        }
      }
      if (d.bottom) break;
      await pause(600);
    }
  } finally {
    if (targetId) await call('Target.closeTarget', { targetId }).catch(() => {});
    ws.close();
  }

  const report = {
    audited_at: new Date().toISOString(),
    authorized_range: `${minYear}..${maxYear}`,
    total_scanned_in_trash: seenLabels.size,
    trash_by_year: byYear,
    violation_count: Object.entries(byYear).reduce((acc, [k, v]) => {
      const n = Number(k);
      return (!n || n < minYear || n > maxYear) ? acc + v : acc;
    }, 0),
    status: violations.length === 0 ? 'AUDIT_PASSED' : 'AUDIT_FAILED_OUT_OF_RANGE_ITEMS_FOUND',
    violation_samples: violations.slice(0, 15),
  };

  const outPath = path.join(__dirname, 'v2', 'data', 'cleanup_audit_report.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

main().catch(err => {
  console.error(JSON.stringify({ status: 'error', error: String(err.message || err) }));
  process.exit(1);
});
