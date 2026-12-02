/**
 * Portable Google Photos Session Vault (macOS & Windows cross-machine).
 * - `export`: Saves all Google/Photos cookies from active Chrome CDP into `session_vault.json`
 *   inside the profile directory (bypassing OS Keychain / DPAPI machine-lock).
 * - `restore`: Injects saved cookies from `session_vault.json` into Chrome via CDP `Network.setCookie`
 *   and reloads https://photos.google.com so the profile stays logged in on ANY machine.
 *
 * Usage:
 *   node session_vault.js <profileDir> export
 *   node session_vault.js <profileDir> restore
 */
const fs = require('node:fs');
const path = require('node:path');

const GOOGLE_DOMAINS = [
  'google.com',
  'googleusercontent.com',
  'gstatic.com',
  'googleapis.com',
];

function isGoogleCookie(c) {
  const d = String(c.domain || '').toLowerCase().replace(/^\./, '');
  return GOOGLE_DOMAINS.some(g => d === g || d.endsWith('.' + g));
}

async function main() {
  const profileDir = process.argv[2];
  const mode = (process.argv[3] || 'export').toLowerCase();
  if (!profileDir || !['export', 'restore'].includes(mode)) {
    throw new Error('Usage: node session_vault.js <profileDir> <export|restore>');
  }

  const vaultPath = path.join(profileDir, 'session_vault.json');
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

  const call = (method, params = {}, sessionId, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout:${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });

  try {
    const { targetInfos } = await call('Target.getTargets');
    const page =
      targetInfos.find(t => t.type === 'page' && /photos\.google\.com|accounts\.google\.com/.test(t.url)) ||
      targetInfos.find(t => t.type === 'page');
    if (!page) throw new Error('no_page_target');

    const { sessionId } = await call('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await call('Network.enable', {}, sessionId);

    if (mode === 'export') {
      const { cookies } = await call('Storage.getCookies', {}, sessionId);
      const googleCookies = (cookies || []).filter(isGoogleCookie);
      const hasAuth = googleCookies.some(c =>
        ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', '__Secure-1PSID', '__Secure-3PSID'].includes(c.name)
      );
      if (!hasAuth) {
        throw new Error('not_logged_in: Khong tim thay cookie dang nhap Google (SID/SAPISID).');
      }
      const payload = {
        version: 1,
        exported_at: new Date().toISOString(),
        count: googleCookies.length,
        cookies: googleCookies,
      };
      fs.writeFileSync(vaultPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      console.log(JSON.stringify({ status: 'exported', count: googleCookies.length, vault: vaultPath }));
    } else {
      if (!fs.existsSync(vaultPath)) {
        throw new Error('vault_missing: Chua co file session_vault.json de khoi phuc.');
      }
      const payload = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
      const cookies = Array.isArray(payload.cookies) ? payload.cookies : [];
      let restored = 0;
      for (const c of cookies) {
        const clean = {
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || '/',
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
        };
        if (c.sameSite && ['Strict', 'Lax', 'None'].includes(c.sameSite)) clean.sameSite = c.sameSite;
        if (typeof c.expires === 'number' && c.expires > 0) clean.expires = c.expires;
        try {
          const res = await call('Network.setCookie', clean, sessionId);
          if (res?.success) restored++;
        } catch {}
      }
      await call('Page.enable', {}, sessionId);
      await call('Page.navigate', { url: 'https://photos.google.com/' }, sessionId);
      console.log(JSON.stringify({ status: 'restored', restored, total: cookies.length }));
    }
  } finally {
    ws.close();
  }
}

main().catch(err => {
  console.error(JSON.stringify({ status: 'error', error: String(err.message || err) }));
  process.exit(1);
});
