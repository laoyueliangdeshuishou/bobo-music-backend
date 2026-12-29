// BOBO-MUSIC backend — one codebase, two roles (zero dependencies, Node 22).
//
// ROLE=primary  Uppcoder (always-on): config, Telegram bot, Photon SMS queue.
// ROLE=backup   InstaBox (big disk):  config fallback, lyrics/covers library.
// Role comes from the ROLE env var, else role.txt next to this file
// (deploy.sh writes it), else defaults to backup.
// Both roles serve: / /health /api/v1/health /api/v1/metrics /api/v1/config
//   /api/v1/admin/config /admin /api/v1/admin/{overview,config-sync,lyrics,snapshot,
//   setup-code,set-password,sync-user-password,change-password}
//   /api/v1/sources /api/v1/search /api/v1/lyrics /api/v1/cover
// Primary adds: /api/v1/tg-webhook /api/v1/tg-queue[/ack|/count]
//   /api/v1/photon-sms[/recent]
// Backup adds: /api/v1/library/{sync-list,diff,lyrics/bundle,status}
//   /api/v1/library/covers/{520,800}/<key>.jpg
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { send, rateLimited } from './lib/util.mjs';
import { createProbe } from './lib/probe.mjs';
import { createConfig } from './lib/config.mjs';
import { createLibrary } from './lib/library.mjs';
import { createTelegram } from './lib/telegram.mjs';
import { createPhoton } from './lib/photon.mjs';
import { createAdmin } from './lib/admin.mjs';
import { createStore } from './lib/store.mjs';

const PORT = process.env.PORT || 8787;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const startedAt = new Date().toISOString();
let requestCount = 0;

function resolveRole() {
  const fromEnv = String(process.env.ROLE || '').trim().toLowerCase();
  if (fromEnv === 'primary' || fromEnv === 'backup') return fromEnv;
  try {
    const fromFile = fs.readFileSync(path.join(ROOT, 'role.txt'), 'utf8').trim().toLowerCase();
    if (fromFile === 'primary' || fromFile === 'backup') return fromFile;
  } catch {}
  return 'backup';
}
const ROLE = resolveRole();
const IS_PRIMARY = ROLE === 'primary';

const store = createStore({ root: ROOT });
const probe = createProbe({ root: ROOT, getRequestCount: () => requestCount });
const config = createConfig({ root: ROOT, role: ROLE, store });
const library = IS_PRIMARY ? null : createLibrary({ root: ROOT, store });
const telegram = IS_PRIMARY ? createTelegram({ root: ROOT, isAdmin: config.isAdmin, store }) : null;
const photon = IS_PRIMARY ? createPhoton({ root: ROOT, tgSendOwner: telegram.tgSendOwner, store }) : null;
const admin = createAdmin({ root: ROOT, role: ROLE, config, library, telegram, photon, startedAt, getRequestCount: () => requestCount, store });

function homePage() {
  const roleCard = IS_PRIMARY
    ? '运行于 Uppcoder <b>Spark</b> · 主力后端（primary）· always-on，InstaBox 为备用'
    : '运行于 InstaBox <b>ihor-muse</b> · 备用后端（backup）· 空闲 30 分钟暂停';
  const roleRoutes = IS_PRIMARY
    ? '<code>POST /api/v1/tg-webhook</code> Telegram 机器人<br><code>POST /api/v1/photon-sms</code> Photon 短信<br>'
    : '<code>POST /api/v1/library/sync-list|diff|lyrics/bundle</code> 歌词封面全量同步<br><code>GET /api/v1/library/status</code> 同步状态<br>';
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>BOBO-MUSIC 后端</title>
<style>body{font-family:-apple-system,sans-serif;background:#111;color:#eee;margin:0;padding:24px;line-height:1.7}
h1{color:#D2FE02;font-size:22px}code{background:#222;padding:2px 6px;border-radius:6px;color:#D2FE02}
a{color:#D2FE02}.card{background:#1a1a1a;border:1px solid #333;border-radius:14px;padding:16px;margin:12px 0}</style></head>
<body><h1>🎵 BOBO-MUSIC 后端</h1>
<div class="card">${roleCard} · 版本 ${config.loadConfig().backendVersion}</div>
<div class="card"><b>接口</b><br>
<code>GET /health</code> 健康检查<br>
<code>GET /api/v1/config</code> 配置下发<br>
<code>GET /api/v1/sources</code> 音源清单<br>
<code>GET /api/v1/search?q=晴天</code> 歌曲搜索<br>
<code>GET /api/v1/lyrics?title=晴天&amp;artist=周杰伦</code> 歌词（带缓存）<br>
<code>GET /api/v1/cover?title=晴天&amp;artist=周杰伦</code> 封面<br>
${roleRoutes}</div>
<div class="card">试一下：<a href="/api/v1/search?q=%E6%99%B4%E5%A4%A9%20%E5%91%A8%E6%9D%B0%E4%BC%A6">搜索「晴天 周杰伦」</a> ·
<a href="/api/v1/lyrics?title=%E6%99%B4%E5%A4%A9&artist=%E5%91%A8%E6%9D%B0%E4%BC%A6">查歌词</a> ·
<a href="/health">health</a></div></body></html>`;
}

const server = http.createServer(async (req, res) => {
  requestCount++;
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const isLibraryCoverFile = /^\/api\/v1\/library\/covers\/(520|800)\/[0-9a-f]{16}\.jpg$/.test(p);
  if (!isLibraryCoverFile && rateLimited(req.socket.remoteAddress || 'unknown')) return send(res, 429, { error: 'rate_limited' });
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization' }); return res.end(); }
    if (p === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(homePage()); }
    if (p === '/api/v1/metrics') return send(res, 200, await probe.probeMetrics());
    if (p === '/health' || p === '/api/v1/health') {
      const body = { ok: true, service: 'bobo-backend', role: ROLE, version: config.loadConfig().backendVersion, startedAt, requests: requestCount, uptimeSec: Math.round(process.uptime()), storage: store.mode, nodeVersion: process.version };
      if (IS_PRIMARY) { body.tgBot = telegram.health(); body.photonSms = photon.health(); }
      return send(res, 200, body);
    }
    if (p === '/api/v1/config') return send(res, 200, config.loadConfig());
    if (p === '/admin' && req.method === 'GET') return admin.handleAdminPage(req, res);
    if (p === '/api/v1/admin/config' && req.method === 'POST') return config.handleAdminConfig(req, res);
    if (p === '/api/v1/admin/overview' && req.method === 'GET') return admin.handleOverview(req, res, url);
    if (p === '/api/v1/admin/config-sync' && req.method === 'POST') return admin.handleConfigSync(req, res);
    if (p === '/api/v1/admin/lyrics' && req.method === 'GET') return admin.handleLyricsGet(req, res, url);
    if (p === '/api/v1/admin/lyrics' && req.method === 'POST') return admin.handleLyricsPost(req, res);
    if (p === '/api/v1/admin/snapshot' && req.method === 'POST') return admin.handleSnapshotPost(req, res);
    if (p === '/api/v1/admin/setup-code' && req.method === 'POST') return admin.handleSetupCode(req, res);
    if (p === '/api/v1/admin/set-password' && req.method === 'POST') return admin.handleSetPassword(req, res);
    if (p === '/api/v1/admin/sync-user-password' && req.method === 'POST') return admin.handleSyncUserPassword(req, res);
    if (p === '/api/v1/admin/change-password' && req.method === 'POST') return admin.handleChangePassword(req, res);
    if (p === '/api/v1/admin/ipa-upload' && req.method === 'POST') return admin.handleIpaUpload(req, res, url);
    if (p.startsWith('/api/v1/admin/ipa/') && req.method === 'GET') return admin.handleIpaDownload(req, res, url);
    if (IS_PRIMARY) {
      if (p === '/api/v1/tg-webhook' && req.method === 'POST') return telegram.handleTgWebhook(req, res);
      if (p === '/api/v1/photon-sms' && req.method === 'POST') return photon.handlePhotonSms(req, res);
      if (p === '/api/v1/photon-sms/recent' && req.method === 'GET') {
        if (!config.isAdmin(req)) return send(res, 401, { error: 'unauthorized' });
        return send(res, 200, { ok: true, items: photon.photonQueue().slice(-20).reverse() });
      }
      if (p === '/api/v1/tg-queue/count') return send(res, 200, { ok: true, pending: telegram.tgQueuePending() });
      if (p === '/api/v1/tg-queue' || p === '/api/v1/tg-queue/ack') return telegram.handleTgQueueAdmin(req, res, p);
    } else {
      if (p === '/api/v1/library/sync-list' && req.method === 'POST') return library.handleLibrarySyncList(req, res);
      if (p === '/api/v1/library/diff' && req.method === 'POST') return library.handleLibraryDiff(req, res);
      if (p === '/api/v1/library/lyrics/bundle' && req.method === 'POST') return library.handleLibraryLyricsBundle(req, res);
      if (p === '/api/v1/library/status' && req.method === 'GET') return library.handleLibraryStatus(req, res);
      const coverMatch = p.match(/^\/api\/v1\/library\/covers\/(520|800)\/([0-9a-f]{16})\.jpg$/);
      if (coverMatch && (req.method === 'GET' || req.method === 'HEAD')) return library.handleLibraryCover(req, res, coverMatch[1], coverMatch[2]);
    }
    if (p === '/api/v1/sources') return send(res, 200, { sources: config.SOURCES });
    if (p === '/api/v1/search') {
      const q = url.searchParams.get('q');
      if (!q) return send(res, 400, { error: 'missing q' });
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '20'), 50);
      return send(res, 200, await config.searchSongs(q, limit));
    }
    if (p === '/api/v1/lyrics') {
      const title = url.searchParams.get('title'), artist = url.searchParams.get('artist');
      if (!title || !artist) return send(res, 400, { error: 'missing title/artist' });
      const out = await config.getLyrics(title, artist, url.searchParams.get('album'), url.searchParams.get('duration'));
      return out ? send(res, 200, out) : send(res, 404, { error: 'lyrics_not_found' });
    }
    if (p === '/api/v1/cover') {
      const title = url.searchParams.get('title'), artist = url.searchParams.get('artist');
      if (!title || !artist) return send(res, 400, { error: 'missing title/artist' });
      const out = await config.getCover(title, artist);
      return out ? send(res, 200, out) : send(res, 404, { error: 'cover_not_found' });
    }
    return send(res, 404, { error: 'not_found', path: p });
  } catch (e) {
    if (e.code) return send(res, e.code, { error: e.message });
    return send(res, 502, { error: 'upstream_failed', detail: String(e.message || e) });
  }
});
server.listen(PORT, () => console.log(`bobo-backend (${ROLE}) listening on ${PORT}`));
