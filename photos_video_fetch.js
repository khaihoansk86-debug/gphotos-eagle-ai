/**
 * Batch MP4 Proxy Video Fetcher via Chrome DevTools Protocol.
 * Downloads playable 720p (=m22) / 360p (=m18) MP4 videos from Google Photos
 * using the authenticated Chrome profile session.
 * Fallback: fetches the photo page HTML inside the photos.google.com tab to
 * extract signed video stream URLs if direct FIFE =m22/=m18 is unavailable.
 */
const fs = require('node:fs');
const path = require('node:path');

function buildCandidateUrls(thumbUrl, quality = '1080p') {
  const urls = [];
  try {
    const u = new URL(thumbUrl);
    if (u.protocol !== 'https:') return urls;
    const base = thumbUrl.split('=')[0];
    const query = u.search || '';
    if (quality === 'original') {
      urls.push(`${base}=dv${query}`, `${base}=m37${query}`, `${base}=m22${query}`, `${base}=m18${query}`);
    } else if (quality === '1080p') {
      // Full HD 1080p (=m37), fallback to 720p (=m22) if source clip is <1080p, then =dv
      urls.push(`${base}=m37${query}`, `${base}=m22${query}`, `${base}=dv${query}`);
    } else if (quality === '360p') {
      urls.push(`${base}=m18${query}`, `${base}=m22${query}`);
    } else {
      urls.push(`${base}=m22${query}`, `${base}=m18${query}`);
    }
  } catch {}
  return urls;
}

function isMp4Buffer(buf) {
  if (!buf || buf.length < 1024) return false;
  // MP4 / MOV files contain 'ftyp' at byte offset 4..8
  const box = buf.subarray(4, 8).toString('ascii');
  if (box === 'ftyp' || box === 'moov' || box === 'mdat' || box === 'wide') return true;
  // WebM / Matroska magic bytes 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  return false;
}

async function main() {
  const profileDir = process.argv[2];
  const reqRaw = fs.readFileSync(0, 'utf8');
  const payload = JSON.parse(reqRaw);
  const items = payload.items || [];
  const quality = payload.quality || 'original';
  const concurrency = Math.max(1, Math.min(6, Number(payload.concurrency) || 3));
  const maxBytes = (Number(payload.max_mb) || 800) * 1024 * 1024;

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  if (!fs.existsSync(portFile)) {
    throw new Error('chrome_not_open');
  }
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

  const call = (method, params = {}, sessionId, timeoutMs = 120000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout:${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });

  const { targetInfos } = await call('Target.getTargets');
  const pages = targetInfos.filter(t => t.type === 'page' && /^https:\/\/photos\.google\.com\//.test(t.url));
  if (!pages.length) {
    ws.close();
    throw new Error('no_photos_tab');
  }

  const { sessionId } = await call('Target.attachToTarget', { targetId: pages[0].targetId, flatten: true });
  await call('Page.enable', {}, sessionId);
  const { frameTree } = await call('Page.getFrameTree', {}, sessionId);
  const frameId = frameTree.frame.id;

  async function fetchStreamToFile(urlStr, outPath) {
    const { resource } = await call(
      'Network.loadNetworkResource',
      { frameId, url: urlStr, options: { disableCache: false, includeCredentials: true } },
      sessionId,
      180000
    );
    if (!resource || !resource.success || resource.httpStatusCode !== 200 || !resource.stream) {
      return { ok: false, status: resource?.httpStatusCode || 0 };
    }
    const ct = String(resource.headers?.['content-type'] || resource.headers?.['Content-Type'] || '').toLowerCase();
    if (ct.startsWith('image/') || ct.startsWith('text/html')) {
      await call('IO.close', { handle: resource.stream }, sessionId).catch(() => {});
      return { ok: false, status: 200, reason: 'not_video:' + ct };
    }

    const tmpPath = outPath + '.part';
    const fd = fs.openSync(tmpPath, 'w');
    let total = 0;
    let firstChecked = false;
    let validVideo = false;
    try {
      while (true) {
        const part = await call('IO.read', { handle: resource.stream, size: 262144 }, sessionId, 30000);
        const bytes = Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8');
        if (!firstChecked && bytes.length > 0) {
          firstChecked = true;
          validVideo = ct.startsWith('video/') || ct === 'application/octet-stream' || isMp4Buffer(bytes);
          if (!validVideo) {
            return { ok: false, status: 200, reason: 'invalid_magic' };
          }
        }
        total += bytes.length;
        if (total > maxBytes) {
          return { ok: false, status: 200, reason: 'too_large' };
        }
        if (bytes.length > 0) fs.writeSync(fd, bytes);
        if (part.eof) break;
      }
      fs.closeSync(fd);
      if (total > 4096 && validVideo) {
        fs.renameSync(tmpPath, outPath);
        return { ok: true, bytes: total };
      }
      try { fs.unlinkSync(tmpPath); } catch {}
      return { ok: false, status: 200, reason: 'too_small' };
    } catch (err) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(tmpPath); } catch {}
      return { ok: false, reason: String(err.message || err) };
    } finally {
      await call('IO.close', { handle: resource.stream }, sessionId).catch(() => {});
    }
  }

  async function extractStreamUrlsFromPhotoPage(photoUrl) {
    if (!photoUrl) return [];
    try {
      const expr = `
        (async () => {
          const resp = await fetch(${JSON.stringify(photoUrl)}, { credentials: 'include' });
          if (!resp.ok) return [];
          const html = await resp.text();
          const urls = new Set();
          const re1 = /https:\\/\\/video-downloads\\.googleusercontent\\.com\\/[A-Za-z0-9_\\-=%&?\\/.]+/g;
          for (const m of html.matchAll(re1)) urls.add(m[0].replace(/\\\\u003d/g, '=').replace(/\\\\u0026/g, '&'));
          const re2 = /https:\\/\\/lh3\\.googleusercontent\\.com\\/pw\\/[A-Za-z0-9_\\-]+/g;
          for (const m of html.matchAll(re2)) {
            urls.add(m[0] + '=m22');
            urls.add(m[0] + '=m18');
          }
          return [...urls].slice(0, 8);
        })()
      `;
      const res = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId, 20000);
      return Array.isArray(res?.result?.value) ? res.result.value : [];
    } catch {
      return [];
    }
  }

  let done = 0, ok = 0, failed = 0, cursor = 0, totalBytes = 0;
  const total = items.length;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= total) break;
      const it = items[idx];
      let success = false;
      let bytes = 0;
      let lastErr = '';
      try {
        const candidates = buildCandidateUrls(it.thumbnail_url || it.url || '', quality);
        for (const u of candidates) {
          const r = await fetchStreamToFile(u, it.out_path);
          if (r.ok) { success = true; bytes = r.bytes; break; }
          lastErr = r.reason || `http_${r.status}`;
        }
        if (!success && it.photo_url) {
          const pageUrls = await extractStreamUrlsFromPhotoPage(it.photo_url);
          for (const u of pageUrls) {
            const r = await fetchStreamToFile(u, it.out_path);
            if (r.ok) { success = true; bytes = r.bytes; break; }
            lastErr = r.reason || `http_${r.status}`;
          }
        }
      } catch (e) {
        lastErr = String(e.message || e);
      }
      if (success) {
        ok++;
        totalBytes += bytes;
      } else {
        failed++;
      }
      done++;
      process.stdout.write(JSON.stringify({
        event: 'progress', done, total, ok, failed,
        id: it.id, success, bytes, total_mb: +(totalBytes / (1024 * 1024)).toFixed(2),
        error: success ? '' : lastErr
      }) + '\n');
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(concurrency, total || 1); i++) workers.push(worker());
  await Promise.all(workers);

  ws.close();
  process.stdout.write(JSON.stringify({
    event: 'complete', done, total, ok, failed,
    total_mb: +(totalBytes / (1024 * 1024)).toFixed(2)
  }) + '\n');
}

main().catch(err => {
  process.stderr.write(String(err.message || err) + '\n');
  process.exit(1);
});
