import fs from 'node:fs';
import path from 'node:path';
import { send, readBodyJSON } from './util.mjs';

// Admin panel: /admin page + /api/v1/admin/{overview,config-sync,lyrics}.
// Auth: Bearer admin token (admin-token.txt), checked by config.isAdmin.
// The peer host (the other role) is configured by PEER_URL env or a
// peer-url.txt file next to server.mjs (backup-url.txt / primary-url.txt
// also accepted). No host addresses are hardcoded in source.
export function createAdmin({ root, role, config, library, telegram, photon, startedAt, getRequestCount }) {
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

function localOverview() {
  const out = {
    ok: true, role, startedAt, uptimeSec: Math.round(process.uptime()),
    requests: getRequestCount(), config: config.loadConfig(),
    peerConfigured: !!peerUrl(),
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
  const patch = await readBodyJSON(req, 16384);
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
</style></head><body>
<h1>🎵 BOBO 后端管理</h1>
<div id="login" class="card">
<h2>登录</h2>
<input id="token" type="password" placeholder="输入 admin token" autocomplete="current-password">
<button id="loginBtn">登录</button>
<div class="muted">token 只存在本浏览器会话里，关页面即失效。</div>
</div>
<div id="panel" style="display:none">
<div id="msg"></div>
<div class="card"><h2>状态总览</h2><div class="grid" id="stats"></div>
<div class="muted" id="detail"></div>
<button class="ghost" id="refreshBtn">刷新状态</button><button class="ghost" id="logoutBtn">退出</button></div>
<div class="card"><h2>公告与开关</h2>
<textarea id="announcement" style="min-height:64px" placeholder="公告（留空=不显示）"></textarea>
<input id="minAppVersion" placeholder="最低 App 版本，如 1.0.0">
<div id="features"></div>
<button id="saveConfigBtn">保存并同步两台</button></div>
<div class="card"><h2>歌词修正</h2>
<input id="songId" inputmode="numeric" placeholder="歌曲 ID（网易云）">
<button class="ghost" id="loadLyricBtn">查看现有歌词</button>
<div class="muted" id="lyricMeta"></div>
<textarea id="lyricSynced" placeholder="带时间轴歌词（LRC）"></textarea>
<textarea id="lyricPlain" placeholder="纯文本歌词（可留空，自动生成）" style="min-height:90px"></textarea>
<button id="saveLyricBtn">保存修正</button>
<div class="muted">修正优先于自动抓取，App 下次同步拿到新版。</div></div>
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
  $('features').innerHTML=FEATURES.map(function(f){
    return '<label>'+f[1]+' <span class="muted">'+f[0]+'</span><input type="checkbox" id="f-'+f[0]+'"'+(o.config.features[f[0]]?' checked':'')+'></label>';
  }).join('');
}
function load(){
  return api('/api/v1/admin/overview').then(function(o){
    $('login').style.display='none';$('panel').style.display='block';render(o);msg('已登录，状态已更新',true);
  }).catch(function(e){msg('登录失败：'+e.message,false)});
}
$('loginBtn').onclick=function(){sessionStorage.setItem('bobo-admin-token',$('token').value.trim());load()};
$('logoutBtn').onclick=function(){sessionStorage.removeItem('bobo-admin-token');location.reload()};
$('refreshBtn').onclick=load;
$('saveConfigBtn').onclick=function(){
  var features={};FEATURES.forEach(function(f){features[f[0]]=$('f-'+f[0]).checked});
  api('/api/v1/admin/config-sync',{method:'POST',body:JSON.stringify({
    announcement:$('announcement').value,minAppVersion:$('minAppVersion').value.trim(),features:features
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
if(token())load();
</script></body></html>`;
}

function handleAdminPage(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  return res.end(adminPage());
}

return { handleAdminPage, handleOverview, handleConfigSync, handleLyricsGet, handleLyricsPost };
}
