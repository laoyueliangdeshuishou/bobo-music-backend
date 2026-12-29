import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { send, fetchJSON, timingSafeEqualStr } from './util.mjs';

// App config (announcement / feature switches), admin write, and the legacy
// iTunes/LRCLIB search/lyrics/cover endpoints. Runs on both roles.
export function createConfig({ root, role }) {
const ROOT = root;
const CACHE_DIR = path.join(ROOT, 'cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });
// ---- tiny disk cache (24h) ----
function cacheKey(s) { return crypto.createHash('sha256').update(s).digest('hex').slice(0, 32); }
function cacheGet(key) {
  try {
    const f = path.join(CACHE_DIR, key + '.json');
    const st = fs.statSync(f);
    if (Date.now() - st.mtimeMs > 24 * 3600 * 1000) return null;
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch { return null; }
}
function cacheSet(key, val) {
  try { fs.writeFileSync(path.join(CACHE_DIR, key + '.json'), JSON.stringify(val)); } catch {}
}

const DEFAULT_CONFIG = {
  app: 'BOBO-MUSIC',
  backendVersion: '0.1.0-prototype',
  minAppVersion: '1.0.0',
  features: { borderBeamTrial: true, thinkingOrbs: true, serverLyrics: true, serverCover: true },
  announcement: role === 'primary' ? '后端运行于 Uppcoder Spark（主力），InstaBox 为备用。' : '后端原型运行于 InstaBox ihor-muse，空闲 30 分钟暂停，唤醒约 1 秒。',
};
// config.json sits next to server.mjs; edit it to flip switches / announcement
// without touching code or restarting — read fresh on every request.
function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    return { ...DEFAULT_CONFIG, ...raw, features: { ...DEFAULT_CONFIG.features, ...(raw.features || {}) } };
  } catch { return DEFAULT_CONFIG; }
}

// ---- admin write (panel space): Bearer token in admin-token.txt next to server.mjs ----
function adminToken() {
  try { return fs.readFileSync(path.join(ROOT, 'admin-token.txt'), 'utf8').trim(); } catch { return ''; }
}
function isAdmin(req) {
  const token = adminToken();
  if (!token) return false;
  const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return timingSafeEqualStr(given, token);
}
const FEATURE_KEYS = ['borderBeamTrial', 'thinkingOrbs', 'serverLyrics', 'serverCover'];
async function handleAdminConfig(req, res) {
  if (!isAdmin(req)) return send(res, 401, { error: 'unauthorized' });
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 16384) return send(res, 413, { error: 'too_large' }); }
  let patch;
  try { patch = JSON.parse(body || '{}'); } catch { return send(res, 400, { error: 'bad_json' }); }
  return send(res, 200, { ok: true, config: applyConfigPatch(patch) });
}
function applyConfigPatch(patch) {
  const file = path.join(ROOT, 'config.json');
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (typeof patch.announcement === 'string') raw.announcement = patch.announcement.slice(0, 500);
  if (typeof patch.minAppVersion === 'string' && /^\d+(\.\d+){0,3}$/.test(patch.minAppVersion)) raw.minAppVersion = patch.minAppVersion;
  if (patch.features && typeof patch.features === 'object') {
    raw.features = { ...(raw.features || {}) };
    for (const k of FEATURE_KEYS) if (typeof patch.features[k] === 'boolean') raw.features[k] = patch.features[k];
  }
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2));
  fs.renameSync(tmp, file);
  return loadConfig();
}

const SOURCES = [
  { id: 'lrclib', name: 'LRCLIB 歌词', type: 'lyrics', enabled: true },
  { id: 'itunes', name: 'iTunes 元数据/封面', type: 'metadata', enabled: true },
  { id: 'netease', name: '网易云音乐', type: 'playback', enabled: false, note: 'App 内现有主接口，后端转发待官方授权路径确认' },
  { id: 'qqmusic', name: 'QQ 音乐', type: 'playback', enabled: false, note: '无公开完整官方 API，暂不接入' },
];

async function searchSongs(q, limit) {
  const key = cacheKey('search2:' + q + ':' + limit);
  const hit = cacheGet(key); if (hit) return { ...hit, cached: true };
  const url = 'https://itunes.apple.com/search?term=' + encodeURIComponent(q) +
    '&media=music&entity=song&limit=' + limit + '&country=TW';
  const data = await fetchJSON(url);
  const songs = (data.results || []).map(s => ({
    id: String(s.trackId), title: s.trackName, artist: s.artistName, album: s.collectionName,
    durationSec: s.trackTimeMillis ? Math.round(s.trackTimeMillis / 1000) : null,
    cover: (s.artworkUrl100 || '').replace('100x100', '600x600'),
    previewUrl: s.previewUrl || null, source: 'itunes',
  }));
  const out = { query: q, count: songs.length, songs };
  cacheSet(key, out);
  return { ...out, cached: false };
}

async function getLyrics(title, artist, album, duration) {
  const key = cacheKey('lyrics:' + title + '|' + artist);
  const hit = cacheGet(key); if (hit) return { ...hit, cached: true };
  let data = null;
  const params = new URLSearchParams({ track_name: title, artist_name: artist });
  if (album) params.set('album_name', album);
  if (duration) params.set('duration', duration);
  try { data = await fetchJSON('https://lrclib.net/api/get?' + params); } catch {}
  if (!data || (!data.syncedLyrics && !data.plainLyrics)) {
    const sp = new URLSearchParams({ track_name: title, artist_name: artist });
    const list = await fetchJSON('https://lrclib.net/api/search?' + sp).catch(() => []);
    data = Array.isArray(list) ? list.find(x => x.syncedLyrics) || list[0] : null;
  }
  if (!data) return null;
  const out = {
    title: data.trackName, artist: data.artistName, album: data.albumName,
    durationSec: data.duration, instrumental: !!data.instrumental,
    syncedLyrics: data.syncedLyrics || null, plainLyrics: data.plainLyrics || null,
    source: 'lrclib',
  };
  cacheSet(key, out);
  return { ...out, cached: false };
}

async function getCover(title, artist) {
  const r = await searchSongs(artist + ' ' + title, 5);
  const song = r.songs[0];
  if (!song) return null;
  return { title: song.title, artist: song.artist, album: song.album, cover: song.cover, source: 'itunes', cached: r.cached };
}


return { loadConfig, isAdmin, handleAdminConfig, applyConfigPatch, SOURCES, searchSongs, getLyrics, getCover };
}
