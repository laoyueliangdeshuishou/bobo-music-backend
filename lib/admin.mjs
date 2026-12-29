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
  for (const k of ['site', 'builds', 'accounts']) {
    if (body[k] !== undefined && (typeof body[k] !== 'object' || body[k] === null || Array.isArray(body[k]))) return 'bad_' + k;
  }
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
  const [probes, github] = await Promise.all([
    Promise.all(servers.map(probeOne)),
    githubLive(repo).catch((e) => ({ repo, error: String(e.message || e) })),
  ]);
  const data = { at: new Date().toISOString(), servers: probes, github };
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

function adminPage() {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>BOBO 后端管理</title>
<style>
*{box-sizing:border-box}body{font-family:-apple-system,sans-serif;background:#0d0d0d;color:#eee;margin:0;padding:16px;line-height:1.55}
h1{color:#D2FE02;font-size:20px;margin:4px 0 12px}h2{font-size:15px;margin:0 0 10px;color:#D2FE02}
.card{background:#1a1a1a;border:1px solid #2c2c2c;border-radius:14px;padding:14px;margin:10px 0}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}.stat{background:#222;border-radius:10px;padding:10px}
.stat b{display:block;font-size:19px;color:#fff}.stat span{color:#999;font-size:12px}
input,textarea{width:100%;background:#111;border:1px solid #333;color:#eee;border-radius:10px;padding:11px;font-size:15px;margin:6px 0}
textarea{min-height:150px;font-size:13px}
button{background:#D2FE02;color:#111;border:0;border-radius:10px;padding:11px 18px;font-size:15px;font-weight:700;margin:6px 6px 0 0}
button.ghost{background:#2a2a2a;color:#eee}
label{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #262626}
label input{width:auto;transform:scale(1.35)}
.ok{color:#7ee787}.bad{color:#ff7b72}.muted{color:#999;font-size:13px}
#msg{white-space:pre-wrap;margin:10px 0;font-size:14px}
nav{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}
nav a{background:#222;color:#eee;text-decoration:none;border-radius:999px;padding:6px 12px;font-size:13px}
.row{display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid #262626;font-size:14px}
.row:last-child{border-bottom:0}.row .r{text-align:right;color:#ccc}
a{color:#D2FE02}
</style></head><body>
<h1>🎵 全家桶后台</h1>
<div id="login" class="card">
<h2>登录</h2>
<input id="token" type="password" placeholder="输入你的登录密钥" autocomplete="current-password">
<button id="loginBtn">登录</button>
<div class="muted">密钥只存在本浏览器会话里，关页面即失效。</div>
</div>
<div id="panel" style="display:none">
<nav><a href="#sec-bobo">BOBO 后端</a><a href="#sec-servers">服务器</a><a href="#sec-site">小网站</a><a href="#sec-builds">构建</a><a href="#sec-accounts">账号额度</a></nav>
<div id="msg"></div>
<div class="card"><h2>全家桶总览</h2><div class="grid" id="homeStats"></div>
<div class="muted" id="snapMeta"></div></div>
<div class="card" id="sec-bobo"><h2>BOBO 后端</h2><div class="grid" id="stats"></div>
<div class="muted" id="detail"></div>
<button class="ghost" id="refreshBtn">刷新状态</button><button class="ghost" id="logoutBtn">退出</button></div>
<div class="card" id="sec-servers"><h2>服务器（五台）</h2><div id="servers"></div>
<div class="muted">能实时探的显示实时结果；探不到的显示快照状态并标注时间。</div></div>
<div class="card" id="sec-site"><h2>小网站</h2><div id="site"></div></div>
<div class="card" id="sec-builds"><h2>构建</h2><div id="builds"></div></div>
<div class="card" id="sec-accounts"><h2>账号与额度</h2><div id="accounts"></div>
<div class="muted">签到/赠金为快照数据，标注更新时间；后台不替你签到或领取。</div></div>
<div class="card"><h2>公告与开关</h2>
<textarea id="announcement" style="min-height:64px" placeholder="公告（留空=不显示）"></textarea>
<input id="minAppVersion" placeholder="最低 App 版本，如 1.0.0">
<div id="features"></div>
<h2 style="margin-top:14px">主题与文案（服务器下发）</h2>
<label>主题色 accentColor <span><input type="color" id="accentColorPick" style="width:52px;padding:2px;vertical-align:middle"> <input id="accentColor" style="width:110px;display:inline-block" placeholder="#D2FE02"></span></label>
<label>主题色上的文字 accentTextColor <span><input type="color" id="accentTextColorPick" style="width:52px;padding:2px;vertical-align:middle"> <input id="accentTextColor" style="width:110px;display:inline-block" placeholder="#111111"></span></label>
<input id="textHomeTitle" placeholder="首页标题 homeTitle">
<input id="textRecommendTitle" placeholder="推荐位标题 recommendTitle">
<input id="textEmptyTitle" placeholder="空状态标题 emptyStateTitle">
<input id="textEmptySubtitle" placeholder="空状态副标题 emptyStateSubtitle">
<div class="muted">首页推荐位 homeSections：一行一个，格式「标题|副标题|类型」，类型可填 recommend/recent/liked/daily/custom；全部留空 = App 用内置布局。</div>
<textarea id="homeSections" style="min-height:84px" placeholder="为你推荐|根据你的喜好|recommend"></textarea>
<label>维护提示 maintenance <input type="checkbox" id="maintenanceEnabled"></label>
<input id="maintenanceTitle" placeholder="维护标题">
<input id="maintenanceMessage" placeholder="维护说明文案">
<button id="saveConfigBtn">保存并同步两台</button></div>
<div class="card"><h2>歌词修正</h2>
<input id="songId" inputmode="numeric" placeholder="歌曲 ID（网易云）">
<button class="ghost" id="loadLyricBtn">查看现有歌词</button>
<div class="muted" id="lyricMeta"></div>
<textarea id="lyricSynced" placeholder="带时间轴歌词（LRC）"></textarea>
<textarea id="lyricPlain" placeholder="纯文本歌词（可留空，自动生成）" style="min-height:90px"></textarea>
<button id="saveLyricBtn">保存修正</button>
<div class="muted">修正优先于自动抓取，App 下次同步拿到新版。</div></div>
<div class="card"><h2>修改登录密钥</h2>
<input id="changePw" type="password" placeholder="新密钥（至少 6 位）" autocomplete="new-password">
<button id="changePwBtn">修改密钥</button>
<div class="muted">改完两台服务器同步生效，下次用新密钥登录。</div></div>
</div>
<script>
var $=function(id){return document.getElementById(id)};
var FEATURES=[['borderBeamTrial','发光边框'],['thinkingOrbs','Thinking Orbs'],['serverLyrics','服务器歌词'],['serverCover','服务器封面']];
function token(){return sessionStorage.getItem('bobo-admin-token')||''}
function msg(t,ok){var m=$('msg');m.textContent=t;m.className=ok?'ok':'bad'}
function api(path,opts){
  opts=opts||{};opts.headers={'Content-Type':'application/json','Authorization':'Bearer '+token()};
  return fetch(path,opts).then(function(r){return r.json().then(function(b){if(!r.ok)throw new Error(b.error||r.status);return b})});
}
function stat(v,label){return '<div class="stat"><b>'+v+'</b><span>'+label+'</span></div>'}
function fmtBytes(n){if(!n&&n!==0)return '-';if(n>1e9)return (n/1e9).toFixed(2)+' GB';if(n>1e6)return (n/1e6).toFixed(0)+' MB';return Math.round(n/1e3)+' KB'}
function fmtUptime(s){if(s>86400)return (s/86400).toFixed(1)+' 天';if(s>3600)return (s/3600).toFixed(1)+' 小时';return Math.round(s/60)+' 分钟'}
function render(o){
  var lib=(o.library)||(o.peer&&o.peer.library)||null;
  var primary=o.role==='primary'?o:(o.peer&&o.peer.role==='primary'?o.peer:null);
  var html='';
  html+=stat(o.role,'本机角色')+stat(fmtUptime(o.uptimeSec),'本机运行');
  html+=stat(o.peer?(o.peer.reachable?'通':'不通'):'-','另一台');
  if(primary){html+=stat(primary.queues.tgPending,'Telegram 待同步');html+=stat(primary.queues.photon,'Photon 短信队列');
    html+=stat(primary.tgBot.tokenConfigured&&primary.tgBot.cleanupEnabled?'正常':'异常','机器人/清理');}
  if(lib){html+=stat(lib.total,'歌单总数');html+=stat(lib.ready.lyrics,'歌词就绪');
    html+=stat(lib.ready.covers520,'520 封面就绪');html+=stat(lib.ready.covers800,'800 封面就绪');
    html+=stat(lib.missing.lyrics,'缺歌词');html+=stat(lib.queueLength,'抓取队列');
    html+=stat(fmtBytes(lib.diskBytes),'歌词封面占用');}
  $('stats').innerHTML=html;
  var d=[];
  if(primary)d.push('机器人钥匙 '+(primary.tgBot.tokenConfigured?'已配':'未配')+' · 自动清理 '+(primary.tgBot.cleanupEnabled?'开':'关')+' · 按钮 '+(primary.tgBot.buttons?'开':'关')+' · Photon '+(primary.photonSms.secretConfigured?'已配':'未配'));
  if(o.peer&&!o.peer.reachable)d.push('另一台拉不到：'+(o.peer.error||''));
  $('detail').textContent=d.join('\\n');
  $('announcement').value=o.config.announcement||'';
  $('minAppVersion').value=o.config.minAppVersion||'';
  var th=o.config.theme||{},tx=o.config.texts||{},mt=o.config.maintenance||{};
  $('accentColor').value=th.accentColor||'#D2FE02';$('accentColorPick').value=(th.accentColor||'#D2FE02').slice(0,7);
  $('accentTextColor').value=th.accentTextColor||'#111111';$('accentTextColorPick').value=(th.accentTextColor||'#111111').slice(0,7);
  $('textHomeTitle').value=tx.homeTitle||'';$('textRecommendTitle').value=tx.recommendTitle||'';
  $('textEmptyTitle').value=tx.emptyStateTitle||'';$('textEmptySubtitle').value=tx.emptyStateSubtitle||'';
  $('homeSections').value=(o.config.homeSections||[]).map(function(x){return x.title+'|'+(x.subtitle||'')+'|'+(x.type||'custom')}).join('\\n');
  $('maintenanceEnabled').checked=!!mt.enabled;$('maintenanceTitle').value=mt.title||'';$('maintenanceMessage').value=mt.message||'';
  $('features').innerHTML=FEATURES.map(function(f){
    return '<label>'+f[1]+' <span class="muted">'+f[0]+'</span><input type="checkbox" id="f-'+f[0]+'"'+(o.config.features[f[0]]?' checked':'')+'></label>';
  }).join('');
}

function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function fmtTime(t){if(!t)return '未知';var d=new Date(t);return isNaN(d)?esc(t):d.toLocaleString('zh-CN',{hour12:false})}
function row(l,r){return '<div class="row"><div>'+l+'</div><div class="r">'+r+'</div></div>'}
function renderAll(o){
  var snap=o.snapshot||(o.peer&&o.peer.snapshot)||null;
  var live=o.live||{};
  var probes={};(live.servers||[]).forEach(function(x){probes[x.name]=x});
  var servers=(snap&&snap.servers)||[];
  var online=servers.filter(function(sv){var pr=probes[sv.name];return pr&&pr.online}).length;
  var probed=servers.filter(function(sv){return sv.healthUrl}).length;
  var lib=(o.library)||(o.peer&&o.peer.library)||null;
  var home='';
  home+=stat(servers.length?online+'/'+probed:'-','服务器在线（可探）');
  if(lib)home+=stat(lib.ready.lyrics+'/'+lib.total,'歌词就绪');
  var ld=snap&&snap.builds&&snap.builds.latestDelivered;
  home+=stat(ld?esc(ld.version):'-','最近交付 IPA');
  var alt=snap&&snap.accounts&&snap.accounts.altare;
  home+=stat(alt?(alt.checkedIn?'已签':'未签/未知'):'-','Altare 今日签到');
  $('homeStats').innerHTML=home;
  $('snapMeta').textContent=snap?('快照更新：'+fmtTime(snap.updatedAt||snap.receivedAt)+' · 实时探针：'+fmtTime(live.at)):'还没有快照数据（等 oo 推送），下方服务器/构建为实时探针结果';
  $('servers').innerHTML=servers.length?servers.map(function(sv){
    var pr=probes[sv.name]||{};
    var st=sv.healthUrl?(pr.online?'<span class="ok">在线</span> '+(pr.ms!=null?pr.ms+'ms':''):'<span class="bad">探不到</span>')
      :esc(sv.status||'未知')+' <span class="muted">(快照)</span>';
    var extra=[];
    if(pr.cpuPercent!=null)extra.push('CPU '+pr.cpuPercent+'%');
    if(pr.memUsedBytes)extra.push('内存 '+fmtBytes(pr.memUsedBytes)+(pr.memTotalBytes?' / '+fmtBytes(pr.memTotalBytes):''));
    if(pr.diskUsedBytes)extra.push('磁盘已用 '+fmtBytes(pr.diskUsedBytes));
    if(sv.note)extra.push(esc(sv.note));
    return row('<b>'+esc(sv.name)+'</b>'+(extra.length?'<div class="muted">'+extra.join(' · ')+'</div>':''),st);
  }).join(''):'<div class="muted">未知：还没有服务器快照</div>';
  var site=(snap&&snap.site)||null;
  $('site').innerHTML=site?(
    row('站点',site.url?'<a href="'+esc(site.url)+'" target="_blank">'+esc(site.url)+'</a>':'未知')+
    row('Telegram 板块条目',site.telegramItems!=null?esc(site.telegramItems):'未知（需 key，未接入）')+
    row('最近条目',fmtTime(site.latestItemAt))+
    (site.note?row('备注',esc(site.note)):'')
  ):'<div class="muted">未知：还没有小网站快照</div>';
  var gh=live.github||{};
  var b='';
  if(ld)b+=row('最近交付 IPA','<b>'+esc(ld.version)+'</b> · '+esc(ld.source||'')+(ld.pullRequest?' · PR #'+esc(ld.pullRequest):'')+'<div class="muted">'+esc(ld.branch||'')+'</div>');
  if(snap&&snap.builds){
    if(snap.builds.bitriseQuotaExhausted!=null)b+=row('Bitrise 额度',snap.builds.bitriseQuotaExhausted?'<span class="bad">已耗尽</span>':'可用');
    if(snap.builds.circleciQuotaExhausted!=null)b+=row('CircleCI 额度',snap.builds.circleciQuotaExhausted?'<span class="bad">已耗尽</span>':'可用');
  }
  if(gh.error)b+=row('GitHub 实时','<span class="bad">拉不到</span> '+esc(gh.error));
  (gh.pulls||[]).forEach(function(pr){b+=row('PR #'+pr.number+' '+esc(pr.title),esc(pr.state)+'<div class="muted">'+fmtTime(pr.updatedAt)+'</div>')});
  (gh.runs||[]).slice(0,3).forEach(function(r){b+=row('Actions '+esc(r.name)+' · '+esc(r.branch||''),esc(r.conclusion||r.status)+'<div class="muted">'+fmtTime(r.createdAt)+'</div>')});
  $('builds').innerHTML=b||'<div class="muted">未知</div>';
  var ac=(snap&&snap.accounts)||{};
  var a='';
  if(ac.altare)a+=row('Altare 签到',(ac.altare.checkedIn?'<span class="ok">已签</span>':'未签/未知')+' · 连签 '+esc(ac.altare.streakDays!=null?ac.altare.streakDays:'-')+' 天<div class="muted">bolts '+esc(ac.altare.balanceBolts!=null?ac.altare.balanceBolts:'-')+' · '+fmtTime(ac.altare.confirmedAt)+'</div>');
  if(ac.photon)a+=row('Photon 赠金',(ac.photon.creditUsd!=null?'$'+esc(ac.photon.creditUsd):'未知')+'<div class="muted">下次续费 '+esc(ac.photon.renewalDate||'未知')+'</div>');
  if(ac.e2b)a+=row('E2B 额度',esc(ac.e2b.creditNote||'未知')+'<div class="muted">到期 '+esc(ac.e2b.expires||'未知')+'</div>');
  $('accounts').innerHTML=a||'<div class="muted">未知：还没有账号快照</div>';
}
function load(){
  return api('/api/v1/admin/overview').then(function(o){
    $('login').style.display='none';$('panel').style.display='block';render(o);renderAll(o);msg('已登录，状态已更新',true);
  }).catch(function(e){msg('登录失败：'+e.message,false)});
}
$('loginBtn').onclick=function(){sessionStorage.setItem('bobo-admin-token',$('token').value.trim());load()};
$('logoutBtn').onclick=function(){sessionStorage.removeItem('bobo-admin-token');location.reload()};
$('refreshBtn').onclick=load;
$('accentColorPick').oninput=function(){$('accentColor').value=$('accentColorPick').value.toUpperCase()};
$('accentTextColorPick').oninput=function(){$('accentTextColor').value=$('accentTextColorPick').value.toUpperCase()};
$('saveConfigBtn').onclick=function(){
  var features={};FEATURES.forEach(function(f){features[f[0]]=$('f-'+f[0]).checked});
  var sections=$('homeSections').value.split('\\n').map(function(line){
    var parts=line.split('|').map(function(x){return x.trim()});
    return parts[0]?{title:parts[0],subtitle:parts[1]||'',type:parts[2]||'custom',enabled:true}:null;
  }).filter(Boolean);
  api('/api/v1/admin/config-sync',{method:'POST',body:JSON.stringify({
    announcement:$('announcement').value,minAppVersion:$('minAppVersion').value.trim(),features:features,
    theme:{accentColor:$('accentColor').value.trim(),accentTextColor:$('accentTextColor').value.trim()},
    texts:{homeTitle:$('textHomeTitle').value,recommendTitle:$('textRecommendTitle').value,
      emptyStateTitle:$('textEmptyTitle').value,emptyStateSubtitle:$('textEmptySubtitle').value},
    homeSections:sections,
    maintenance:{enabled:$('maintenanceEnabled').checked,title:$('maintenanceTitle').value,message:$('maintenanceMessage').value}
  })}).then(function(r){
    if(r.peer.ok)msg('公告开关已保存，两台都同步上了',true);
    else msg('本机已保存，但另一台没同步上：'+r.peer.error,false);
  }).catch(function(e){msg('保存失败：'+e.message,false)});
};
$('loadLyricBtn').onclick=function(){
  api('/api/v1/admin/lyrics?id='+encodeURIComponent($('songId').value.trim())).then(function(r){
    if(!r.lyric){$('lyricMeta').textContent='这首歌还没有歌词，可直接填写保存';$('lyricSynced').value='';$('lyricPlain').value='';return}
    $('lyricMeta').textContent='来源 '+(r.lyric.source||'-')+(r.lyric.override?'（已修正版）':'')+' · 更新 '+(r.lyric.updatedAt||'-');
    $('lyricSynced').value=r.lyric.synced||'';$('lyricPlain').value=r.lyric.plain||'';
  }).catch(function(e){msg('查歌词失败：'+e.message,false)});
};
$('saveLyricBtn').onclick=function(){
  api('/api/v1/admin/lyrics',{method:'POST',body:JSON.stringify({
    id:Number($('songId').value.trim()),synced:$('lyricSynced').value,plain:$('lyricPlain').value
  })}).then(function(){msg('歌词修正已保存，App 下次同步生效',true)})
  .catch(function(e){msg('保存歌词失败：'+e.message,false)});
};
$('changePwBtn').onclick=function(){
  var pw=$('changePw').value;
  if(pw.length<6){msg('新密钥至少 6 位',false);return}
  api('/api/v1/admin/change-password',{method:'POST',body:JSON.stringify({newPassword:pw})})
  .then(function(r){
    sessionStorage.setItem('bobo-admin-token',pw);$('changePw').value='';
    if(r.peer&&r.peer.ok)msg('登录密钥已修改，两台都同步上了，下次用新密钥登录',true);
    else msg('本机已改，但另一台没同步上：'+(r.peer&&r.peer.error),false);
  }).catch(function(e){msg('修改密钥失败：'+e.message,false)});
};
if(token())load();
</script></body></html>`;
}

function handleAdminPage(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  return res.end(adminPage());
}

return { handleAdminPage, handleOverview, handleConfigSync, handleLyricsGet, handleLyricsPost, handleSnapshotPost, handleSetupCode, handleSetPassword, handleSyncUserPassword, handleChangePassword };
}
