import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { send, readBodyJSON, timingSafeEqualStr } from './util.mjs';

// Admin panel: /admin page + /api/v1/admin/{overview,config-sync,lyrics,snapshot}.
// "All services" sections (servers / small site / builds / accounts) come
// from an operator-pushed snapshot (admin-snapshot.json, see
// push-snapshot.mjs) plus live probes of the public health/metrics URLs
// listed in the snapshot and the public GitHub API. Snapshot data is
// always shown with its update time; nothing is presented as live that
// is not.
// Auth: Bearer internal token or the owner's own password (config.isAdmin);
// setup-code / sync-user-password accept only the internal token.
// The peer host (the other role) is configured by PEER_URL env or a
// peer-url.txt file next to server.mjs (backup-url.txt / primary-url.txt
// also accepted). No host addresses are hardcoded in source.
export function createAdmin({ root, role, config, library, telegram, photon, startedAt, getRequestCount, store }) {
const ROOT = root;
const IS_PRIMARY = role === 'primary';

function peerUrl() {
  const fromEnv = String(process.env.PEER_URL || '').trim();
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  for (const name of ['peer-url.txt', 'backup-url.txt', 'primary-url.txt']) {
    try {
      const v = fs.readFileSync(path.join(ROOT, name), 'utf8').trim();
      if (/^https?:\/\//.test(v)) return v.replace(/\/$/, '');
    } catch {}
  }
  return '';
}

// stricter limit for admin API: 60/min/IP
const adminHits = new Map();
function adminRateLimited(ip) {
  const now = Date.now();
  const arr = (adminHits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now); adminHits.set(ip, arr);
  return arr.length > 60;
}
function guard(req, res) {
  if (adminRateLimited(req.socket.remoteAddress || 'unknown')) { send(res, 429, { error: 'rate_limited' }); return false; }
  if (!config.isAdmin(req)) { send(res, 401, { error: 'unauthorized' }); return false; }
  return true;
}
function bearer(req) { return (req.headers.authorization || '').replace(/^Bearer\s+/i, ''); }

async function peerFetch(req, pathname, opts = {}) {
  const base = peerUrl();
  if (!base) throw new Error('peer_not_configured');
  const r = await fetch(base + pathname, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer(req), ...(opts.headers || {}) },
    signal: AbortSignal.timeout(10000),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('peer_' + r.status + (body.error ? ':' + body.error : ''));
  return body;
}


// ---- operator snapshot (all-services sections) ----
const SNAPSHOT_FILE = path.join(ROOT, 'admin-snapshot.json');
function loadSnapshot() {
  if (store) return store.getDoc('admin-snapshot', SNAPSHOT_FILE, null);
  try { return JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8')); } catch { return null; }
}
function validateSnapshot(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'snapshot_not_object';
  if (body.servers !== undefined) {
    if (!Array.isArray(body.servers) || body.servers.length > 20) return 'bad_servers';
    for (const sv of body.servers) {
      if (!sv || typeof sv !== 'object' || typeof sv.name !== 'string' || !sv.name) return 'bad_server_entry';
      for (const k of ['healthUrl', 'metricsUrl']) {
        if (sv[k] !== undefined && sv[k] !== null && !isPublicHttps(sv[k])) return 'bad_server_url';
      }
    }
  }
  for (const k of ['site', 'builds', 'accounts', 'cloudflare', 'telegram', 'welfare']) {
    if (body[k] !== undefined && (typeof body[k] !== 'object' || body[k] === null || Array.isArray(body[k]))) return 'bad_' + k;
  }
  if (body.crons !== undefined && (!Array.isArray(body.crons) || body.crons.length > 60)) return 'bad_crons';
  return '';
}
function isPublicHttps(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:') return false;
    const h = url.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
    return h.includes('.');
  } catch { return false; }
}
async function handleSnapshotPost(req, res) {
  if (!guard(req, res)) return;
  const body = await readBodyJSON(req, 256 * 1024);
  const err = validateSnapshot(body);
  if (err) return send(res, 400, { error: err });
  const snapshot = { ...body, receivedAt: new Date().toISOString() };
  if (store) store.setDoc('admin-snapshot', SNAPSHOT_FILE, snapshot);
  else {
    const tmp = SNAPSHOT_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(snapshot));
    fs.renameSync(tmp, SNAPSHOT_FILE);
  }
  liveCache = { at: 0, data: null };
  return send(res, 200, { ok: true, receivedAt: snapshot.receivedAt });
}

// ---- live probes (public health/metrics + GitHub), cached ----
let liveCache = { at: 0, data: null };
async function probeOne(sv) {
  const t0 = Date.now();
  const out = { name: sv.name, online: null, ms: null, error: null };
  if (!sv.healthUrl) { out.error = 'no_public_probe'; return out; }
  try {
    const r = await fetch(sv.healthUrl, { signal: AbortSignal.timeout(4000) });
    out.ms = Date.now() - t0;
    out.online = r.ok;
    if (!r.ok) out.error = 'http_' + r.status;
  } catch (e) { out.online = false; out.ms = Date.now() - t0; out.error = 'unreachable'; }
  if (out.online && sv.metricsUrl) {
    try {
      const m = await (await fetch(sv.metricsUrl, { signal: AbortSignal.timeout(4000) })).json();
      out.cpuPercent = m.cpu?.percent ?? null;
      out.memUsedBytes = m.memory?.usedBytes ?? null;
      out.memTotalBytes = m.memory?.totalBytes ?? null;
      out.diskUsedBytes = m.disk?.dirUsedBytes ?? m.disk?.usedBytes ?? null;
      out.uptimeSec = m.uptimeSec ?? null;
    } catch {}
  }
  return out;
}
async function githubLive(repo) {
  const headers = { 'User-Agent': 'bobo-backend-admin', Accept: 'application/vnd.github+json' };
  const get = async (path) => {
    const r = await fetch('https://api.github.com/repos/' + repo + path, { headers, signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error('github_' + r.status);
    return r.json();
  };
  const [pulls, runs] = await Promise.all([
    get('/pulls?state=all&per_page=5&sort=updated&direction=desc'),
    get('/actions/runs?per_page=5'),
  ]);
  return {
    repo,
    pulls: pulls.map((p) => ({ number: p.number, title: p.title, state: p.merged_at ? 'merged' : p.state, updatedAt: p.updated_at, url: p.html_url })),
    runs: (runs.workflow_runs || []).map((r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion, branch: r.head_branch, createdAt: r.created_at, url: r.html_url })),
  };
}
async function liveData(snapshot) {
  if (liveCache.data && Date.now() - liveCache.at < 60000) return liveCache.data;
  const servers = Array.isArray(snapshot?.servers) ? snapshot.servers : [];
  const repo = snapshot?.builds?.repo || 'laoyueliangdeshuishou/bobo-music-ios';
  const probes = await Promise.all(servers.map(probeOne));
  const data = { at: new Date().toISOString(), servers: probes };
  liveCache = { at: Date.now(), data };
  return data;
}

function localOverview() {
  const out = {
    ok: true, role, startedAt, uptimeSec: Math.round(process.uptime()),
    requests: getRequestCount(), config: config.loadConfig(),
    peerConfigured: !!peerUrl(), snapshot: loadSnapshot(), storage: store ? store.info() : null,
  };
  if (IS_PRIMARY) {
    out.tgBot = telegram.health();
    out.photonSms = photon.health();
    out.queues = { tgPending: telegram.tgQueuePending(), photon: photon.photonQueue().length };
  } else {
    out.library = library.statusObject();
  }
  return out;
}

async function handleOverview(req, res, url) {
  if (!guard(req, res)) return;
  const out = localOverview();
  if (url.searchParams.get('local') !== '1') {
    out.live = await liveData(out.snapshot || null).catch((e) => ({ error: String(e.message || e) }));
    if (!peerUrl()) out.peer = { reachable: false, error: 'peer_not_configured' };
    else {
      try {
        const peer = await peerFetch(req, '/api/v1/admin/overview?local=1');
        out.peer = { reachable: true, ...peer };
      } catch (e) { out.peer = { reachable: false, error: String(e.message || e) }; }
    }
  }
  return send(res, 200, out);
}

async function handleConfigSync(req, res) {
  if (!guard(req, res)) return;
  const patch = await readBodyJSON(req, 65536);
  const applied = config.applyConfigPatch(patch);
  const result = { ok: true, local: { ok: true, config: applied }, peer: { ok: false, error: 'peer_not_configured' } };
  if (peerUrl()) {
    try {
      const peer = await peerFetch(req, '/api/v1/admin/config', { method: 'POST', body: JSON.stringify(patch) });
      result.peer = { ok: true, config: peer.config };
    } catch (e) { result.peer = { ok: false, error: String(e.message || e) }; }
  }
  result.ok = result.peer.ok;
  return send(res, 200, result);
}

async function handleLyricsGet(req, res, url) {
  if (!guard(req, res)) return;
  const id = Number(url.searchParams.get('id'));
  if (!Number.isInteger(id) || id <= 0) return send(res, 400, { error: 'bad_id' });
  if (!IS_PRIMARY) return send(res, 200, { ok: true, id, lyric: library.getLyric(id) });
  try { return send(res, 200, await peerFetch(req, '/api/v1/admin/lyrics?id=' + id)); }
  catch (e) { return send(res, 502, { error: 'peer_unreachable', detail: String(e.message || e) }); }
}

async function handleLyricsPost(req, res) {
  if (!guard(req, res)) return;
  const body = await readBodyJSON(req, 256 * 1024);
  const id = Number(body.id);
  if (!Number.isInteger(id) || id <= 0) return send(res, 400, { error: 'bad_id' });
  const synced = typeof body.synced === 'string' ? body.synced.slice(0, 100000) : '';
  const plain = typeof body.plain === 'string' ? body.plain.slice(0, 100000) : '';
  if (!synced && !plain) return send(res, 400, { error: 'empty_lyrics' });
  if (!IS_PRIMARY) return send(res, 200, { ok: true, id, lyric: library.setLyricOverride(id, synced, plain) });
  try {
    return send(res, 200, await peerFetch(req, '/api/v1/admin/lyrics', {
      method: 'POST', body: JSON.stringify({ id, synced, plain }),
    }));
  } catch (e) { return send(res, 502, { error: 'peer_unreachable', detail: String(e.message || e) }); }
}

// ---- owner-set login password ----
// Flow: operator (internal token) mints a one-time setup code (30 min,
// only its sha256 is stored); owner opens /admin?setup=<code> and picks a
// password; the scrypt hash is stored locally and synced to the peer with
// the internal token, so the same password works on both hosts. The
// internal token itself is untouched (automation keeps using it).
const SETUP_FILE = path.join(ROOT, 'admin-setup.json');
function guardInternal(req, res) {
  if (adminRateLimited(req.socket.remoteAddress || 'unknown')) { send(res, 429, { error: 'rate_limited' }); return false; }
  if (!config.isInternalAdmin(req)) { send(res, 401, { error: 'unauthorized' }); return false; }
  return true;
}
function validNewPassword(v) { return typeof v === 'string' && v.length >= 6 && v.length <= 128; }
async function syncPasswordToPeer(record) {
  const base = peerUrl();
  if (!base) return { ok: false, error: 'peer_not_configured' };
  try {
    const r = await fetch(base + '/api/v1/admin/sync-user-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.internalToken() },
      body: JSON.stringify({ salt: record.salt, hash: record.hash }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: 'peer_' + r.status + (body.error ? ':' + body.error : '') };
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}
async function handleSetupCode(req, res) {
  if (!guardInternal(req, res)) return;
  const setupCode = crypto.randomBytes(24).toString('base64url'); // 192-bit, one-time
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const tmp = SETUP_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({
    codeHash: crypto.createHash('sha256').update(setupCode).digest('hex'), expiresAt,
  }), { mode: 0o600 });
  fs.renameSync(tmp, SETUP_FILE); // a new code replaces any old one
  return send(res, 200, { ok: true, setupCode, expiresAt });
}
async function handleSetPassword(req, res) {
  if (adminRateLimited(req.socket.remoteAddress || 'unknown')) return send(res, 429, { error: 'rate_limited' });
  const body = await readBodyJSON(req, 65536);
  if (!validNewPassword(body.newPassword)) return send(res, 400, { error: 'bad_password_length' });
  let setup = null;
  try { setup = JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8')); } catch {}
  if (!setup || !setup.codeHash || Date.now() > Date.parse(setup.expiresAt || '')) {
    return send(res, 410, { error: 'setup_code_expired' });
  }
  const givenHash = crypto.createHash('sha256').update(String(body.setupCode || '')).digest('hex');
  if (!timingSafeEqualStr(givenHash, setup.codeHash)) return send(res, 401, { error: 'bad_setup_code' });
  const record = config.setUserPassword(body.newPassword);
  try { fs.unlinkSync(SETUP_FILE); } catch {} // one-time: burn the code
  const peer = await syncPasswordToPeer(record);
  return send(res, 200, { ok: true, peer });
}
async function handleSyncUserPassword(req, res) {
  if (!guardInternal(req, res)) return;
  const body = await readBodyJSON(req, 65536);
  if (!/^[0-9a-f]{32}$/.test(body.salt || '') || !/^[0-9a-f]{128}$/.test(body.hash || '')) {
    return send(res, 400, { error: 'bad_password_record' });
  }
  config.writeUserPasswordRecord({ salt: body.salt, hash: body.hash });
  return send(res, 200, { ok: true });
}
async function handleChangePassword(req, res) {
  if (!guard(req, res)) return;
  const body = await readBodyJSON(req, 65536);
  if (!validNewPassword(body.newPassword)) return send(res, 400, { error: 'bad_password_length' });
  const record = config.setUserPassword(body.newPassword);
  const peer = await syncPasswordToPeer(record);
  return send(res, 200, { ok: true, peer });
}


// Recent successful IPAs: operator uploads the newest 3 next to the snapshot
// push; download requires the admin login (Bearer, or ?token= for browsers).
const IPA_DIR = path.join(ROOT, 'ipa');
const IPA_NAME_RE = /^[A-Za-z0-9._-]+\.ipa$/;
async function handleIpaUpload(req, res, url) {
  if (!guard(req, res)) return;
  const name = url.searchParams.get('name') || '';
  if (!IPA_NAME_RE.test(name) || name.includes('..')) return send(res, 400, { error: 'bad_name' });
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 20 * 1024 * 1024) return send(res, 413, { error: 'too_large' }); chunks.push(c); }
  fs.mkdirSync(IPA_DIR, { recursive: true });
  const tmp = path.join(IPA_DIR, name + '.tmp');
  fs.writeFileSync(tmp, Buffer.concat(chunks));
  fs.renameSync(tmp, path.join(IPA_DIR, name));
  // keep only the newest 6 files
  const files = fs.readdirSync(IPA_DIR).filter((f) => f.endsWith('.ipa'))
    .map((f) => ({ f, t: fs.statSync(path.join(IPA_DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  for (const { f } of files.slice(6)) fs.unlinkSync(path.join(IPA_DIR, f));
  return send(res, 200, { ok: true, name, size });
}
function handleIpaDownload(req, res, url) {
  const name = decodeURIComponent(url.pathname.split('/').pop() || '');
  const token = bearer(req) || url.searchParams.get('token') || '';
  if (!config.isAdmin({ headers: { authorization: 'Bearer ' + token } })) return send(res, 401, { error: 'unauthorized' });
  if (!IPA_NAME_RE.test(name) || name.includes('..')) return send(res, 400, { error: 'bad_name' });
  const file = path.join(IPA_DIR, name);
  if (!fs.existsSync(file)) return send(res, 404, { error: 'not_found' });
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': fs.statSync(file).size,
    'Content-Disposition': 'attachment; filename="' + name + '"',
  });
  return fs.createReadStream(file).pipe(res);
}

function adminPage() {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>全家桶后台</title>
<style>
:root{--bg:#08090a;--surface:#0f1011;--card:#191a1b;--border:#23252a;--text:#f7f8f8;--sub:#d0d6e0;--muted:#8a8f98;--accent:#5e6ad2;--accent-bright:#828fff;--on-accent:#ffffff;--ok:#27a644;--warn:#fc7840;--bad:#eb5757;--info:#26b5ce}
*{box-sizing:border-box}body{font-family:Inter,-apple-system,'PingFang SC',sans-serif;background:var(--bg);color:var(--text);margin:0;padding:16px;line-height:1.55;font-size:14px}
h1{color:var(--text);font-size:20px;margin:4px 0 8px;letter-spacing:-.01em}h2{font-size:15px;margin:0 0 10px;color:var(--text);font-weight:600}
.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:15px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}.stat{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:10px}
.stat b{display:block;font-size:19px;color:var(--text);font-family:'Berkeley Mono',ui-monospace,'SF Mono',Menlo,monospace;font-weight:600}.stat span{color:var(--muted);font-size:12px}
input,textarea{width:100%;background:var(--surface);border:1px solid var(--border);color:var(--text);border-radius:6px;padding:11px;font-size:15px;margin:6px 0;font-family:inherit}
input:focus,textarea:focus{outline:none;border-color:var(--accent)}
textarea{min-height:64px;font-size:14px}
button{background:var(--accent);color:var(--on-accent);border:0;border-radius:9999px;padding:11px 18px;font-size:15px;font-weight:600;margin:6px 6px 0 0;font-family:inherit;cursor:pointer}
button:active{background:var(--accent-bright)}
button.ghost{background:var(--surface);color:var(--sub);border:1px solid var(--border)}
label{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border)}
label input{width:auto;transform:scale(1.35)}
.ok{color:var(--ok)}.bad{color:var(--bad)}.muted{color:var(--muted);font-size:13px}
#msg{white-space:pre-wrap;margin:4px 0 8px;font-size:14px;min-height:20px;color:var(--info)}
.row{display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid var(--border);font-size:14px;color:var(--sub)}
.row:last-child{border-bottom:0}.row .r{text-align:right;color:var(--text);white-space:nowrap;font-family:'Berkeley Mono',ui-monospace,'SF Mono',Menlo,monospace;font-size:13px}
a{color:var(--accent-bright)}
#pager{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none;-webkit-overflow-scrolling:touch}
#pager::-webkit-scrollbar{display:none}
.page{flex:0 0 100%;scroll-snap-align:start;scroll-snap-stop:always;padding:2px;max-height:calc(100dvh - 150px);overflow-y:auto}
#pageBar{display:flex;align-items:center;justify-content:space-between;margin:2px 0 8px}
#pageTitle{font-size:15px;font-weight:600;color:var(--text)}
#dots{display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end}
#dots i{width:7px;height:7px;border-radius:50%;background:var(--border);cursor:pointer}
#dots i.on{background:var(--accent)}


/* ===== 第二版版式：极光玻璃 + 顶部胶囊导航（纯 CSS/JS 复刻） ===== */
body{padding:0 16px 24px;background:var(--bg)}
body::before,body::after{content:"";position:fixed;border-radius:50%;filter:blur(70px);opacity:.34;pointer-events:none;z-index:0}
body::before{width:85vw;height:55vh;background:radial-gradient(closest-side,#5e6ad2,transparent);top:-22vh;left:-25vw;animation:drift 16s ease-in-out infinite alternate}
body::after{width:75vw;height:50vh;background:radial-gradient(closest-side,#26b5ce,transparent);bottom:-20vh;right:-25vw;animation:drift 20s ease-in-out infinite alternate-reverse}
@keyframes drift{from{transform:translate(0,0) scale(1)}to{transform:translate(60px,26px) scale(1.15)}}
body>*{position:relative;z-index:1}
.card{background:rgba(25,26,27,.55);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border:1px solid rgba(130,143,255,.16);border-radius:16px}
.stat{background:rgba(15,16,17,.5);border-color:rgba(130,143,255,.14)}
/* 顶部大标题 */
#topHead{padding:22px 2px 6px}
#topHead h1{font-size:30px;margin:0;letter-spacing:-.02em}
#topHead .sub{color:var(--muted);font-size:13px;margin-top:2px}
/* 横向胶囊导航条 */
#topNav{position:relative;display:flex;gap:2px;overflow-x:auto;scrollbar-width:none;padding:4px;margin:10px 0 12px;background:rgba(15,16,17,.55);backdrop-filter:blur(16px);border:1px solid rgba(130,143,255,.16);border-radius:9999px}
#topNav::-webkit-scrollbar{display:none}
#topNav i{position:absolute;top:4px;bottom:4px;border-radius:9999px;background:var(--accent);transition:left .34s cubic-bezier(.6,0,.2,1.35),width .34s;z-index:0}
#topNav button{flex:0 0 auto;position:relative;z-index:1;background:none;color:var(--muted);margin:0;padding:8px 15px;font-size:14px;border-radius:9999px;white-space:nowrap}
#topNav button:active{background:none}
#topNav button.on{color:#fff;font-weight:600}
#pageBar{display:none}
.page{max-height:calc(100dvh - 215px)}
/* 总览英雄区 */
.hero{text-align:center;padding:20px 10px 14px}
.hero .big{font-size:64px;line-height:1;font-weight:700;letter-spacing:-.03em;color:var(--text);font-family:'Berkeley Mono',ui-monospace,'SF Mono',Menlo,monospace}
.hero .big small{font-size:22px;color:var(--muted);font-weight:500}
.hero .cap{color:var(--muted);font-size:13px;margin-top:6px}
.ringWrap{display:flex;align-items:center;justify-content:center;gap:22px}
.ring{width:104px;height:104px;flex:0 0 auto}
.ring circle{fill:none;stroke-width:9}
.ring .bgc{stroke:rgba(130,143,255,.15)}
.ring .fgc{stroke:var(--accent-bright);stroke-linecap:round;transform:rotate(-90deg);transform-origin:center;transition:stroke-dashoffset 1s ease}
.ring text{fill:var(--text);font-size:21px;font-weight:700;text-anchor:middle;font-family:'Berkeley Mono',ui-monospace,monospace}
.heroSide{text-align:left}
.heroSide .big{font-size:40px}
.bar{height:8px;border-radius:9999px;background:rgba(130,143,255,.15);overflow:hidden;margin-top:6px}
.bar i{display:block;height:100%;border-radius:9999px;background:linear-gradient(90deg,var(--accent),var(--accent-bright));transition:width 1s ease}
.bar.warn i{background:linear-gradient(90deg,var(--warn),#ffb199)}
.bar.bad i{background:linear-gradient(90deg,var(--bad),#ff9d9d)}
.qrow{padding:10px 0;border-bottom:1px solid rgba(130,143,255,.12)}
.qrow:last-child{border-bottom:0}
.qrow .top{display:flex;justify-content:space-between;font-size:14px;color:var(--sub)}
.qrow .top .r{color:var(--text);font-family:'Berkeley Mono',ui-monospace,monospace;font-size:13px}
/* 横滑服务器卡片带 */
.strip{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none;margin:12px -15px 4px;padding:2px 15px 8px}
.strip::-webkit-scrollbar{display:none}
.scard{flex:0 0 62%;scroll-snap-align:start;background:rgba(15,16,17,.55);border:1px solid rgba(130,143,255,.16);border-radius:16px;padding:16px}
.scard b{font-size:16px;display:block}
.scard .st{margin-top:8px;font-size:14px}
.scard .muted{margin-top:4px}
.secCap{color:var(--muted);font-size:12px;margin:14px 0 2px;letter-spacing:.06em}
/* 手风琴展开卡 */
.acc{border:1px solid rgba(130,143,255,.16);border-radius:14px;margin-bottom:9px;background:rgba(15,16,17,.5);overflow:hidden}
.accHead{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:14px;cursor:pointer;font-size:15px}
.accHead .r{color:var(--text);font-family:'Berkeley Mono',ui-monospace,monospace;font-size:13px;text-align:right}
.accHead .chev{color:var(--muted);transition:transform .3s;flex:0 0 auto}
.acc.open .chev{transform:rotate(180deg)}
.accBody{max-height:0;overflow:hidden;transition:max-height .38s ease}
.acc.open .accBody{max-height:220px}
.accBody .inner{padding:0 14px 14px;color:var(--sub);font-size:14px}
.acc.alert{border-color:var(--bad);box-shadow:0 0 16px rgba(235,87,87,.28)}
.acc.warn{border-color:var(--warn);box-shadow:0 0 16px rgba(252,120,64,.24)}
/* Animated List 错峰 */
.page.in .row,.page.in .acc,.page.in .scard{animation:slidein .45s both}
.page.in .row:nth-child(2),.page.in .acc:nth-child(2){animation-delay:.05s}
.page.in .row:nth-child(3),.page.in .acc:nth-child(3){animation-delay:.1s}
.page.in .row:nth-child(4),.page.in .acc:nth-child(4){animation-delay:.15s}
.page.in .row:nth-child(5),.page.in .acc:nth-child(5){animation-delay:.2s}
.page.in .row:nth-child(6),.page.in .acc:nth-child(6){animation-delay:.25s}
.page.in .row:nth-child(7),.page.in .acc:nth-child(7){animation-delay:.3s}
.page.in .row:nth-child(8),.page.in .acc:nth-child(8){animation-delay:.35s}
@keyframes slidein{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
/* 公告 Card Swap 3D 堆叠 */
#annStack{position:relative;height:150px;margin-top:16px;perspective:700px}
.ann-card{position:absolute;inset:0;background:rgba(15,16,17,.72);backdrop-filter:blur(14px);border:1px solid rgba(130,143,255,.22);border-radius:16px;padding:16px;transition:all .45s cubic-bezier(.5,1.25,.4,1)}
.ann-card b{display:block;font-size:17px;margin-bottom:6px}
.ann-card span{color:var(--muted);font-size:13px}
@property --ang{syntax:'<angle>';inherits:false;initial-value:0deg}
.star-btn{position:relative;background:var(--accent)}
.star-btn::before{content:"";position:absolute;inset:-2px;border-radius:9999px;padding:2px;background:conic-gradient(from var(--ang),transparent 0 78%,#fff 88%,transparent 100%);-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;animation:star 2.6s linear infinite;pointer-events:none}
@keyframes star{to{--ang:360deg}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}

/* 公告页防晃 + 小色块 */
html,body{overflow-x:hidden}
.page{overflow-x:hidden}
#annStack{overflow:hidden}
.colorRow{display:flex;gap:10px;flex-wrap:nowrap;align-items:center;margin:8px 0}
.colorItem{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--sub);white-space:nowrap}
.colorItem input[type=color]{width:28px;height:28px;padding:0;margin:0;border:1px solid var(--border);border-radius:8px;background:none;transform:none;cursor:pointer}
.colorItem input:not([type=color]){width:64px;padding:5px 7px;margin:0;font-size:12px;transform:none}
</style></head><body>
<div id="topHead"><h1>全家桶后台</h1></div>
<div id="login" class="card">
<h2>登录</h2>
<input id="token" type="password" placeholder="输入你的登录密钥" autocomplete="current-password">
<button id="loginBtn">登录</button>
</div>
<div id="panel" style="display:none">
<div id="pageBar"><div id="pageTitle">总览</div><div id="dots"></div></div><nav id="topNav"><i></i></nav>
<div id="msg"></div>
<div id="pager">
<section class="page" data-title="总览"><div class="card">
<div class="hero"><div class="ringWrap">
<svg class="ring" viewBox="0 0 104 104"><circle class="bgc" cx="52" cy="52" r="44"/><circle class="fgc" id="heroRing" cx="52" cy="52" r="44"/><text x="52" y="60" id="heroRingTxt">-</text></svg>
<div class="heroSide"><div class="big" id="heroBig">-</div><div class="cap">歌词已同步</div>
<div class="cap" id="heroSub" style="margin-top:10px"></div></div>
</div></div>
<div class="secCap">服务器</div><div class="strip" id="homeStrip"></div>
<div class="secCap">额度</div><div id="homeQuota"></div>
<div id="homeStats" style="display:none"></div>
<div class="muted" id="snapMeta" style="margin-top:8px"></div></div></section>
<section class="page" data-title="后端"><div class="card"><h2>后端</h2><div class="grid" id="stats"></div>
<button class="ghost" id="refreshBtn">刷新</button><button class="ghost" id="logoutBtn">退出</button></div><div class="card"><h2>公告</h2>
<label>显示 <input type="checkbox" id="annEnabled"></label>
<input id="annTitle" placeholder="标题">
<textarea id="annBody" placeholder="内容"></textarea>
<div class="colorRow"><span class="colorItem">主题色 <input type="color" id="accentColorPick"> <input id="accentColor" placeholder="#D2FE02"></span><span class="colorItem">文字颜色 <input type="color" id="accentTextColorPick"> <input id="accentTextColor" placeholder="#111111"></span></div>
<button id="saveConfigBtn" class="star-btn">发布</button><div id="annStack"></div><button class="ghost" id="annPrev">上一张</button><button class="ghost" id="annNext">下一张</button></div></section>
<section class="page" data-title="福利提醒"><div class="card"><h2>福利提醒</h2><div id="welfare"></div></div></section>
<section class="page" data-title="定时任务"><div class="card"><h2>定时任务</h2><div id="crons"></div></div></section>
<section class="page" data-title="构建"><div class="card"><h2>构建</h2><div id="builds"></div></div></section>
<section class="page" data-title="Yu网"><div class="card"><h2>Yu网</h2><div id="site"></div></div></section>
<section class="page" data-title="服务器"><div class="card"><h2>服务器</h2><div id="servers"></div></div></section>
<section class="page" data-title="域名"><div class="card"><h2>Cloudflare 域名</h2><div id="cloudflare"></div></div></section>
<section class="page" data-title="Telegram"><div class="card"><h2>Telegram 机器人</h2><div id="telegram"></div></div></section>
<section class="page" data-title="账号额度"><div class="card"><h2>账号额度</h2><div id="accounts"></div></div></section>
<section class="page" data-title="密钥"><div class="card"><h2>修改登录密钥</h2>
<input id="changePw" type="password" placeholder="新密钥（至少 6 位）" autocomplete="new-password">
<button id="changePwBtn">修改</button></div></section>
</div>
</div>
<script>
var $=function(id){return document.getElementById(id)};
function token(){return sessionStorage.getItem('bobo-admin-token')||''}
function msg(t,ok){var m=$('msg');m.textContent=t;m.className=ok?'ok':'bad'}
function api(path,opts){
  opts=opts||{};opts.headers={'Content-Type':'application/json','Authorization':'Bearer '+token()};
  return fetch(path,opts).then(function(r){return r.json().then(function(b){if(!r.ok)throw new Error(b.error||r.status);return b})});
}
function stat(v,label){return '<div class="stat"><b>'+v+'</b><span>'+label+'</span></div>'}
function fmtBytes(n){if(!n&&n!==0)return '-';if(n>1e9)return (n/1e9).toFixed(2)+' GB';if(n>1e6)return (n/1e6).toFixed(0)+' MB';return Math.round(n/1e3)+' KB'}
function fmtUptime(s){if(s>86400)return (s/86400).toFixed(1)+' 天';if(s>3600)return (s/3600).toFixed(1)+' 小时';return Math.round(s/60)+' 分钟'}
function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function fmtTime(t){if(!t)return '未知';var d=new Date(t);if(isNaN(d))return esc(t);
  var p=function(n){return (n<10?'0':'')+n};
  return (d.getMonth()+1)+'/'+d.getDate()+' '+p(d.getHours())+':'+p(d.getMinutes())}
function row(l,r){return '<div class="row"><div>'+l+'</div><div class="r">'+r+'</div></div>'}
var STATUS_ZH={success:'成功',failed:'失败',failure:'失败',finished:'完成',created:'已创建',running:'运行中',
  queued:'排队中',canceled:'已取消',cancelled:'已取消',error:'出错',active:'正常',pending:'待处理'};
function zhStatus(s){return STATUS_ZH[String(s||'').toLowerCase()]||esc(s||'未知')}
function zhSchedule(s){
  s=String(s||'');
  var m=s.match(/^interval@(\\d+)(m|h)$/);
  if(m)return '每 '+(m[2]==='h'?(+m[1]>=24?(+m[1]/24)+' 天':m[1]+' 小时'):m[1]+' 分钟');
  m=s.match(/^daily@(\\d{2}:\\d{2})/);
  if(m)return '每天 '+m[1];
  m=s.match(/^runonce@(\\d{4}-\\d{2}-\\d{2})T(\\d{2}:\\d{2})/);
  if(m)return '一次 '+m[1]+' '+m[2];
  return esc(s);
}
function zhName(n){return esc(String(n||'').replace(/（[^）]*）/g,'').trim())}
function render(o){
  var lib=(o.library)||(o.peer&&o.peer.library)||null;
  var primary=o.role==='primary'?o:(o.peer&&o.peer.role==='primary'?o.peer:null);
  var html='';
  html+=stat(o.role==='primary'?'主力':'备用','本机')+stat(fmtUptime(o.uptimeSec),'运行');
  html+=stat(o.peer?(o.peer.reachable?'正常':'连不上'):'-','备用机连接');
  if(primary){html+=stat(primary.queues.tgPending,'待同步');html+=stat(primary.queues.photon,'短信队列');
    html+=stat(primary.tgBot.tokenConfigured&&primary.tgBot.cleanupEnabled?'正常':'异常','机器人');}
  if(lib){html+=stat(lib.total,'歌单');html+=stat(lib.ready.lyrics,'歌词');
    html+=stat(lib.ready.covers520,'520 封面');html+=stat(lib.ready.covers800,'800 封面');
    html+=stat(lib.missing.lyrics,'缺歌词');html+=stat(lib.queueLength,'队列');
    html+=stat(fmtBytes(lib.diskBytes),'占用');}
  $('stats').innerHTML=html;
  var ann=o.config.announcement||'';
  var nl=ann.indexOf('\\n');
  $('annEnabled').checked=!!ann;
  $('annTitle').value=nl>=0?ann.slice(0,nl):ann;
  $('annBody').value=nl>=0?ann.slice(nl+1):'';
  var th=o.config.theme||{};
  $('accentColor').value=th.accentColor||'#D2FE02';$('accentColorPick').value=(th.accentColor||'#D2FE02').slice(0,7);
  $('accentTextColor').value=th.accentTextColor||'#111111';$('accentTextColorPick').value=(th.accentTextColor||'#111111').slice(0,7);
}
function renderAll(o){
  var snap=o.snapshot||(o.peer&&o.peer.snapshot)||null;
  var live=o.live||{};
  var probes={};(live.servers||[]).forEach(function(x){probes[x.name]=x});
  var servers=(snap&&snap.servers)||[];
  var online=servers.filter(function(sv){var pr=probes[sv.name];return pr&&pr.online}).length;
  var probed=servers.filter(function(sv){return sv.healthUrl}).length;
  var lib=(o.library)||(o.peer&&o.peer.library)||null;
  var home='';
  home+=stat(servers.length?online+'/'+probed:'-','服务器');
  if(lib)home+=stat(lib.ready.lyrics+'/'+lib.total,'歌词');
  var ld=snap&&snap.builds&&snap.builds.latestDelivered;
  home+=stat(ld?esc(ld.version):'-','最近包');
  var alt=snap&&snap.accounts&&snap.accounts.altare;
  home+=stat(alt?(alt.checkedIn?'已签':'未签'):'-','Altare 签到');
  $('homeStats').innerHTML=home;
  $('snapMeta').textContent=snap?('更新 '+fmtTime(snap.updatedAt||snap.receivedAt)):'';
  $('servers').innerHTML=servers.length?servers.map(function(sv){
    var pr=probes[sv.name]||{};
    var st=sv.healthUrl?(pr.online?'<span class="ok">在线</span>'+(pr.ms!=null?' '+pr.ms+' 毫秒':''):'<span class="bad">探不到</span>')
      :esc(sv.status||'未知');
    var extra=[];
    if(pr.cpuPercent!=null)extra.push('处理器 '+pr.cpuPercent+'%');
    if(pr.memUsedBytes)extra.push('内存 '+fmtBytes(pr.memUsedBytes)+(pr.memTotalBytes?' / '+fmtBytes(pr.memTotalBytes):''));
    if(pr.diskUsedBytes)extra.push('磁盘 '+fmtBytes(pr.diskUsedBytes));
    return row('<b>'+esc(sv.name)+'</b>'+(extra.length?'<div class="muted">'+extra.join(' · ')+'</div>':''),st);
  }).join(''):'<div class="muted">未知</div>';
  var site=(snap&&snap.site)||null;
  $('site').innerHTML=site?(
    row('地址',site.url?'<a href="'+esc(site.url)+'" target="_blank">'+esc(String(site.url).replace(/^https?:\\/\\//,'').replace(/\\/$/,''))+'</a>':'未知')+
    row('条目',site.telegramItems!=null?esc(site.telegramItems):'未知')+
    (site.latestItemAt?row('最近',fmtTime(site.latestItemAt)):'')
  ):'<div class="muted">未知</div>';
  var b='';
  if(snap&&snap.builds){
    var br=snap.builds.bitrise;
    if(br)b+=row('Bitrise',esc(br.monthMinutes)+' / '+esc(br.monthLimit)+' 分钟 · '+esc(br.monthBuilds)+' 次'+(snap.builds.bitriseQuotaExhausted?' · <span class="bad">已耗尽</span>':'')+(br.latest?'<div class="muted">#'+esc(br.latest.number)+' '+zhStatus(br.latest.status)+'</div>':''));
    else if(snap.builds.bitriseQuotaExhausted!=null)b+=row('Bitrise',snap.builds.bitriseQuotaExhausted?'<span class="bad">已耗尽</span>':'可用');
    var cc=snap.builds.circleci;
    if(cc)b+=row('CircleCI',esc(cc.monthPipelines)+' 次 · '+(cc.estimatedCredits!=null?'约 '+esc(cc.estimatedCredits)+' / '+esc(cc.creditLimit)+' 点（估算）':esc(cc.creditLimit)+' 点')+(snap.builds.circleciQuotaExhausted?' · <span class="bad">已耗尽</span>':'')+(cc.latest?'<div class="muted">#'+esc(cc.latest.number)+' '+zhStatus(cc.latest.state)+'</div>':''));
    else if(snap.builds.circleciQuotaExhausted!=null)b+=row('CircleCI',snap.builds.circleciQuotaExhausted?'<span class="bad">已耗尽</span>':'可用');
    var cm=snap.builds.codemagic;
    if(cm)b+=row('Codemagic',esc(cm.monthMinutes)+' / '+esc(cm.monthLimit)+' 分钟 · '+esc(cm.monthBuilds)+' 次'+(cm.latest?'<div class="muted">#'+esc(cm.latest.index)+' '+zhStatus(cm.latest.status)+'</div>':''));
    else b+=row('Codemagic','未知');
  }
  var ipas=(snap&&snap.builds&&snap.builds.recentIpas)||[];
  ipas.forEach(function(x){
    b+=row('<b>'+esc(x.version)+'</b> · '+esc(x.source||'')+'<div class="muted">'+fmtTime(x.mtime)+' · '+fmtBytes(x.size)+'</div>',
      '<a href="/api/v1/admin/ipa/'+encodeURIComponent(x.file)+'?token='+encodeURIComponent(token())+'">下载</a>');
  });
  $('builds').innerHTML=b||'<div class="muted">未知</div>';
  var cf=(snap&&snap.cloudflare)||null;
  $('cloudflare').innerHTML=cf?(
    (cf.zones||[]).map(function(z){
      var role=String(z.role||'').replace(/（[^）]*）/g,'').replace('Yu网正式入口','Yu网').replace('备用/未启用','备用');
      return row('<b>'+esc(z.name)+'</b>'+(role?' <span class="muted">'+esc(role)+'</span>':''),
        z.status==='active'?'<span class="ok">正常</span>':zhStatus(z.status))}).join('')+
    (cf.workers||[]).map(function(w){return row(esc(w.id),w.modified?fmtTime(w.modified):'未知')}).join('')
  ):'<div class="muted">未知</div>';
  var tg=(snap&&snap.telegram)||null;
  var primary2=o.role==='primary'?o:(o.peer&&o.peer.role==='primary'?o.peer:null);
  $('telegram').innerHTML=tg?(
    row('机器人',esc(tg.bot)+(primary2?(primary2.tgBot.tokenConfigured?' · <span class="ok">已配</span>':' · <span class="bad">未配</span>'):''))+
    row('频道',esc(tg.channel))+
    row('自动清理',primary2?(primary2.tgBot.cleanupEnabled?'<span class="ok">开</span>':'<span class="bad">关</span>'):'未知')+
    row('待同步',primary2?esc(primary2.queues.tgPending):'未知')+
    row('按钮',esc(tg.buttons||''))+
    row('菜单','<a href="'+esc(tg.menuUrl)+'" target="_blank">'+esc(String(tg.menuUrl||'').replace(/^https?:\\/\\//,'').replace(/\\/$/,''))+'</a>')
  ):'<div class="muted">未知</div>';
  var crons=(snap&&snap.crons)||[];
  $('crons').innerHTML=crons.length?crons.map(function(j){
    return row(zhName(j.name),'<span class="muted">'+zhSchedule(j.schedule)+'</span>');
  }).join(''):'<div class="muted">未知</div>';
  var wf=(snap&&snap.welfare)||null;
  if(wf){
    var w='';
    if(wf.x)w+=row('X 福利',(wf.x.bloggers!=null?esc(wf.x.bloggers)+' 位博主':'未知')+
      '<div class="muted">台账 '+esc(wf.x.ledgerItems)+' 条 · 最近 '+esc(String(wf.x.latestReportedAt||'未知').slice(5))+'</div>');
    if(wf.taobao){
      var days=Math.ceil((new Date(wf.taobao.at)-Date.now())/86400000);
      w+=row('淘宝保证金','还有 <b>'+days+'</b> 天<div class="muted">'+esc(String(wf.taobao.at).slice(0,10))+'</div>');
    }
    $('welfare').innerHTML=w;
  }else $('welfare').innerHTML='<div class="muted">未知</div>';
  var ac=(snap&&snap.accounts)||{};
  var a='';
  if(ac.altare)a+=row('Altare',(ac.altare.checkedIn?'<span class="ok">已签</span>':'未签')+' · 连签 '+esc(ac.altare.streakDays!=null?ac.altare.streakDays:'-')+' 天<div class="muted">余额 '+esc(ac.altare.balanceBolts!=null?ac.altare.balanceBolts:'-')+'</div>');
  if(ac.photon)a+=row('Photon',(ac.photon.creditUsd!=null?'$'+esc(ac.photon.creditUsd):'未知')+'<div class="muted">续费 '+esc(ac.photon.renewalDate||'未知')+'</div>');
  if(ac.e2b)a+=row('E2B',esc(String(ac.e2b.creditNote||'未知').replace(/（[^）]*）/g,''))+'<div class="muted">到期 '+esc(ac.e2b.expires||'未知')+'</div>');
  $('accounts').innerHTML=a||'<div class="muted">未知</div>';
}
// ---- 左右翻页 ----
var pager=$('pager'),pages=[].slice.call(pager.children),curPage=0;
var dots=$('dots');
pages.forEach(function(p,i){
  var d=document.createElement('i');
  d.onclick=function(){goPage(i)};
  dots.appendChild(d);
});
function goPage(i){
  curPage=Math.max(0,Math.min(pages.length-1,i));
  pager.scrollTo({left:curPage*pager.clientWidth,behavior:'smooth'});
  paintPage();
}
function paintPage(){
  $('pageTitle').textContent=pages[curPage].getAttribute('data-title')+' '+(curPage+1)+'/'+pages.length;
  [].slice.call(dots.children).forEach(function(d,i){d.className=i===curPage?'on':''});
}
var scrollTick=false;
pager.addEventListener('scroll',function(){
  if(scrollTick)return;scrollTick=true;
  requestAnimationFrame(function(){
    scrollTick=false;
    var i=Math.round(pager.scrollLeft/pager.clientWidth);
    if(i!==curPage){curPage=i;paintPage()}
  });
});
pager.addEventListener('wheel',function(e){
  if(Math.abs(e.deltaX)>Math.abs(e.deltaY))return;
  var page=pages[curPage];
  var canDown=page.scrollHeight>page.clientHeight+2&&page.scrollTop+page.clientHeight<page.scrollHeight-2;
  var canUp=page.scrollTop>2;
  if((e.deltaY>0&&canDown)||(e.deltaY<0&&canUp))return;
  e.preventDefault();
  if(!pager._wheelLock){
    pager._wheelLock=true;
    goPage(curPage+(e.deltaY>0?1:-1));
    setTimeout(function(){pager._wheelLock=false},450);
  }
},{passive:false});
var drag=null;
pager.addEventListener('pointerdown',function(e){
  if(e.pointerType!=='mouse')return;
  if(e.target.closest('input,textarea,button,a,label'))return;
  drag={x:e.clientX,left:pager.scrollLeft};
});
window.addEventListener('pointermove',function(e){
  if(!drag)return;
  pager.scrollLeft=drag.left-(e.clientX-drag.x);
});
window.addEventListener('pointerup',function(){
  if(!drag)return;drag=null;
  goPage(Math.round(pager.scrollLeft/pager.clientWidth));
});
document.addEventListener('keydown',function(e){
  if(e.target.closest('input,textarea'))return;
  if(e.key==='ArrowRight')goPage(curPage+1);
  if(e.key==='ArrowLeft')goPage(curPage-1);
});
paintPage();
function load(){
  return api('/api/v1/admin/overview').then(function(o){
    $('login').style.display='none';$('panel').style.display='block';render(o);renderAll(o);enhanceV2(o);paintPage();msg('已更新',true);
  }).catch(function(e){msg('登录失败',false)});
}
$('loginBtn').onclick=function(){sessionStorage.setItem('bobo-admin-token',$('token').value.trim());load()};
$('logoutBtn').onclick=function(){sessionStorage.removeItem('bobo-admin-token');location.reload()};
$('refreshBtn').onclick=load;
$('accentColorPick').oninput=function(){$('accentColor').value=$('accentColorPick').value.toUpperCase()};
$('accentTextColorPick').oninput=function(){$('accentTextColor').value=$('accentTextColorPick').value.toUpperCase()};
$('saveConfigBtn').onclick=function(){
  var ann='';
  if($('annEnabled').checked){
    ann=$('annTitle').value.trim();
    if($('annBody').value.trim())ann+=(ann?'\\n':'')+$('annBody').value.trim();
  }
  api('/api/v1/admin/config-sync',{method:'POST',body:JSON.stringify({
    announcement:ann,
    theme:{accentColor:$('accentColor').value.trim(),accentTextColor:$('accentTextColor').value.trim()}
  })}).then(function(r){
    if(r.peer.ok)msg('已保存',true);
    else msg('另一台没同步',false);
  }).catch(function(e){msg('保存失败',false)});
};
$('changePwBtn').onclick=function(){
  var pw=$('changePw').value;
  if(pw.length<6){msg('至少 6 位',false);return}
  api('/api/v1/admin/change-password',{method:'POST',body:JSON.stringify({newPassword:pw})})
  .then(function(r){
    sessionStorage.setItem('bobo-admin-token',pw);$('changePw').value='';
    if(r.peer&&r.peer.ok)msg('已修改',true);
    else msg('另一台没同步',false);
  }).catch(function(e){msg('修改失败',false)});
};
if(token())load();
</script>

<script>
// ===== 第二版版式逻辑 =====
// 顶部胶囊导航（11 页全放，指示器跟随）
var topNav=$('topNav'),navPill=topNav.querySelector('i'),navBtns=[];
pages.forEach(function(p,i){
  var b=document.createElement('button');b.textContent=p.getAttribute('data-title');
  b.onclick=function(){goPage(i)};
  topNav.appendChild(b);navBtns.push(b);
});
function syncNav(){
  var b=navBtns[curPage];
  navPill.style.left=b.offsetLeft+'px';navPill.style.width=b.offsetWidth+'px';
  navBtns.forEach(function(x,j){x.className=j===curPage?'on':''});
  b.scrollIntoView({behavior:'smooth',inline:'center',block:'nearest'});
}
// Count Up
var counted={};
function countUp(el){
  var m=el.textContent.match(/^([\\d,]+(?:\\.\\d+)?)(.*)$/);
  if(!m)return;
  var target=parseFloat(m[1].replace(/,/g,'')),suffix=m[2]||'';
  var dec=(m[1].split('.')[1]||'').length,t0=null;
  function step(t){
    if(!t0)t0=t;
    var k=Math.min(1,(t-t0)/900),e=1-Math.pow(1-k,3);
    el.textContent=(target*e).toFixed(dec).replace(/\\B(?=(\\d{3})+(?!\\d))/g,',')+suffix;
    if(k<1)requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}
function animatePage(){
  pages.forEach(function(pg,i){pg.classList.toggle('in',i===curPage)});
  if(!counted[curPage]){
    counted[curPage]=true;
    pages[curPage].querySelectorAll('.stat b,.hero .big').forEach(countUp);
  }
}
// 总览：英雄区 + 横滑服务器带 + 额度进度条（真实 overview/snapshot 数据）
function enhanceV2(o){
  var snap=o.snapshot||(o.peer&&o.peer.snapshot)||null;
  var builds=(snap&&snap.builds)||{};
  var stats=$('homeStats').children;
  // stats: 服务器 x/y, 歌词 a/b, 最近包, Altare
  var lyrics=stats[1]?stats[1].querySelector('b').textContent:'';
  var m=lyrics.match(/(\\d+)\\/(\\d+)/);
  if(m){
    var pct=Math.round(+m[1]/+m[2]*100);
    $('heroBig').textContent=(+m[1]).toLocaleString();
    $('heroSub').textContent='共 '+(+m[2]).toLocaleString()+' 首 · 最近包 '+(stats[2]?stats[2].querySelector('b').textContent:'-');
    var C=2*Math.PI*44;
    var ring=$('heroRing');
    ring.style.strokeDasharray=C;ring.style.strokeDashoffset=C;
    requestAnimationFrame(function(){ring.style.strokeDashoffset=C*(1-pct/100)});
    $('heroRingTxt').textContent=pct+'%';
  }
  // 服务器横滑带：克隆服务器页行
  var strip=$('homeStrip');strip.innerHTML='';
  [].slice.call($('servers').children).forEach(function(r){
    var d=document.createElement('div');d.className='scard';
    var left=r.children[0],right=r.children[1];
    d.innerHTML=left.innerHTML+'<div class="st">'+(right?right.innerHTML:'')+'</div>';
    strip.appendChild(d);
  });
  // 额度进度条：构建三线 + Altare
  function qrow(name,used,limit,unit,note){
    var pct=limit?Math.min(100,used/limit*100):0;
    var cls=pct>85?'bad':pct>60?'warn':'';
    return '<div class="qrow"><div class="top"><span>'+name+'</span><span class="r">'+used.toLocaleString()+' / '+limit.toLocaleString()+' '+unit+(note?' · '+note:'')+'</span></div><div class="bar '+cls+'"><i style="width:'+pct+'%"></i></div></div>';
  }
  var q='';
  if(builds.bitrise)q+=qrow('Bitrise',builds.bitrise.monthMinutes,builds.bitrise.monthLimit,'分钟',builds.bitrise.monthBuilds+' 次');
  if(builds.circleci&&builds.circleci.estimatedCredits!=null)q+=qrow('CircleCI',builds.circleci.estimatedCredits,builds.circleci.creditLimit,'点','估算');
  if(builds.codemagic)q+=qrow('Codemagic',builds.codemagic.monthMinutes,builds.codemagic.monthLimit,'分钟',builds.codemagic.monthBuilds+' 次');
  $('homeQuota').innerHTML=q||'<div class="muted">未知</div>';
// 服务器/额度/构建：手风琴展开卡（点开详情）
['servers','accounts','builds'].forEach(function(id){
  var box=$(id);
  [].slice.call(box.children).forEach(function(r){
    if(!r.classList.contains('row'))return;
    var left=r.children[0],right=r.children[1];
    var acc=document.createElement('div');acc.className='acc';
    if(/失败|探不到|异常/.test(r.textContent))acc.classList.add('alert');
    else if(/已耗尽|未签/.test(r.textContent))acc.classList.add('warn');
    acc.innerHTML='<div class="accHead"><div>'+left.innerHTML+'</div><div class="r">'+(right?right.innerHTML:'')+'</div><span class="chev">▾</span></div>'+
      '<div class="accBody"><div class="inner">'+left.textContent+(right?' · '+right.textContent:'')+'</div></div>';
    acc.querySelector('.accHead').onclick=function(){acc.classList.toggle('open')};
    box.replaceChild(acc,r);
  });
});
  counted={};paintAnn();animatePage();
}
// 公告 Card Swap 3D 堆叠（手动轮换）
var annCards=[
  function(){return ['公告预览',($('annTitle').value||'（无标题）')+' '+($('annBody').value||'')]},
  function(){return ['显示状态',$('annEnabled').checked?'显示中':'已隐藏']},
  function(){return ['主题色',$('accentColor').value+' / 文字 '+$('accentTextColor').value]}
];
var annIdx=0;
function paintAnn(){
  var box=$('annStack');box.innerHTML='';
  annCards.forEach(function(fn,i){
    var d=document.createElement('div');d.className='ann-card';
    var off=(i-annIdx+annCards.length)%annCards.length;
    d.style.transform='translateX('+(off*12)+'px) translateZ('+(-off*70)+'px) rotateY('+(-off*7)+'deg)';
    d.style.opacity=off===2?'.4':off===1?'.75':'1';d.style.zIndex=10-off;
    var c=fn();d.innerHTML='<b>'+esc(c[0])+'</b><span>'+esc(c[1])+'</span>';
    box.appendChild(d);
  });
}
$('annNext').onclick=function(){annIdx=(annIdx+1)%annCards.length;paintAnn()};
$('annPrev').onclick=function(){annIdx=(annIdx+annCards.length-1)%annCards.length;paintAnn()};
['annTitle','annBody','annEnabled','accentColor','accentTextColor'].forEach(function(id){
  $(id).addEventListener('input',paintAnn);$(id).addEventListener('change',paintAnn);
});
var _paint=paintPage;
paintPage=function(){_paint();syncNav();animatePage()};
paintPage();paintAnn();
</script>
</body></html>`;
}

function handleAdminPage(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  return res.end(adminPage());
}

return { handleAdminPage, handleOverview, handleConfigSync, handleLyricsGet, handleLyricsPost, handleSnapshotPost, handleSetupCode, handleSetPassword, handleSyncUserPassword, handleChangePassword, handleIpaUpload, handleIpaDownload };
}
