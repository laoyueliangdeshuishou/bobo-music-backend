import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { send, fetchJSON, timingSafeEqualStr } from './util.mjs';

// App config (announcement / feature switches), admin write, and the legacy
// iTunes/LRCLIB search/lyrics/cover endpoints. Runs on both roles.
export function createConfig({ root, role, store }) {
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
  // Server-driven expansion (phase 3). Old app versions ignore these.
  theme: { accentColor: '#D2FE02', accentTextColor: '#111111' },
  texts: {
    emptyStateTitle: '暂无内容',
    emptyStateSubtitle: '',
    homeTitle: 'BOBO-MUSIC',
    recommendTitle: '为你推荐',
  },
  homeSections: [], // [] = app uses its built-in home layout
  maintenance: { enabled: false, title: '维护中', message: '' },
};
// config.json sits next to server.mjs; stored in SQLite (mirrored back to
// config.json) when available. Editing config.json directly still works:
// the store detects external edits and re-imports. Read fresh per request.
const CONFIG_FILE = path.join(ROOT, 'config.json');
function loadConfig() {
  const raw = store ? store.getDoc('config', CONFIG_FILE, {}) : (() => {
    try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
  })();
  return {
    ...DEFAULT_CONFIG, ...raw,
    features: { ...DEFAULT_CONFIG.features, ...(raw.features || {}) },
    theme: { ...DEFAULT_CONFIG.theme, ...(raw.theme || {}) },
    texts: { ...DEFAULT_CONFIG.texts, ...(raw.texts || {}) },
    homeSections: Array.isArray(raw.homeSections) ? raw.homeSections : [],
    maintenance: { ...DEFAULT_CONFIG.maintenance, ...(raw.maintenance || {}) },
  };
}

// ---- admin auth ----
// Two credentials, both sent as Bearer:
//  1. internal token (admin-token.txt next to server.mjs) — automation
//     (snapshot push, monitor, peer sync) uses it; never shown to the user.
//  2. user password chosen by the owner in the panel — only a scrypt
//     salted hash is stored (admin-user.json), synced to the peer host.
// isAdmin accepts either; isInternalAdmin only the internal token.
function adminToken() {
  try { return fs.readFileSync(path.join(ROOT, 'admin-token.txt'), 'utf8').trim(); } catch { return ''; }
}
function bearerOf(req) { return (req.headers.authorization || '').replace(/^Bearer\s+/i, ''); }
function isInternalAdmin(req) {
  const token = adminToken();
  return !!token && timingSafeEqualStr(bearerOf(req), token);
}
const USER_PW_FILE = path.join(ROOT, 'admin-user.json');
function userPasswordRecord() {
  try {
    const rec = JSON.parse(fs.readFileSync(USER_PW_FILE, 'utf8'));
    if (rec && typeof rec.salt === 'string' && typeof rec.hash === 'string') return rec;
  } catch {}
  return null;
}
function scryptHash(password, saltHex) {
  return crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 }).toString('hex');
}
function verifyUserPassword(given) {
  if (!given) return false;
  const rec = userPasswordRecord();
  if (!rec) return false;
  try { return timingSafeEqualStr(scryptHash(given, rec.salt), rec.hash); } catch { return false; }
}
function writeUserPasswordRecord(rec) {
  const clean = { algo: 'scrypt', salt: rec.salt, hash: rec.hash, updatedAt: new Date().toISOString() };
  const tmp = USER_PW_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(clean), { mode: 0o600 });
  fs.renameSync(tmp, USER_PW_FILE);
  return clean;
}
function setUserPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return writeUserPasswordRecord({ salt, hash: scryptHash(password, salt) });
}
function isAdmin(req) {
  return isInternalAdmin(req) || verifyUserPassword(bearerOf(req));
}
const FEATURE_KEYS = ['borderBeamTrial', 'thinkingOrbs', 'serverLyrics', 'serverCover'];
async function handleAdminConfig(req, res) {
  if (!isAdmin(req)) return send(res, 401, { error: 'unauthorized' });
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 65536) return send(res, 413, { error: 'too_large' }); }
  let patch;
  try { patch = JSON.parse(body || '{}'); } catch { return send(res, 400, { error: 'bad_json' }); }
  return send(res, 200, { ok: true, config: applyConfigPatch(patch) });
}
const COLOR_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const TEXT_KEYS = { emptyStateTitle: 60, emptyStateSubtitle: 200, homeTitle: 60, recommendTitle: 60 };
const SECTION_TYPES = ['recommend', 'recent', 'liked', 'daily', 'custom'];
function sanitizeHomeSections(v) {
  if (!Array.isArray(v)) return null;
  return v.slice(0, 10).map((sec, i) => {
    if (!sec || typeof sec !== 'object') return null;
    const title = typeof sec.title === 'string' ? sec.title.slice(0, 60) : '';
    if (!title) return null;
    return {
      id: (typeof sec.id === 'string' && /^[a-z0-9_-]{1,40}$/i.test(sec.id)) ? sec.id : 'section-' + (i + 1),
      title,
      subtitle: typeof sec.subtitle === 'string' ? sec.subtitle.slice(0, 120) : '',
      type: SECTION_TYPES.includes(sec.type) ? sec.type : 'custom',
      enabled: sec.enabled !== false,
    };
  }).filter(Boolean);
}
function applyConfigPatch(patch) {
  const raw = store ? store.getDoc('config', CONFIG_FILE, {}) : (() => {
    try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
  })();
  if (typeof patch.announcement === 'string') raw.announcement = patch.announcement.slice(0, 500);
  if (typeof patch.minAppVersion === 'string' && /^\d+(\.\d+){0,3}$/.test(patch.minAppVersion)) raw.minAppVersion = patch.minAppVersion;
  if (patch.features && typeof patch.features === 'object') {
    raw.features = { ...(raw.features || {}) };
    for (const k of FEATURE_KEYS) if (typeof patch.features[k] === 'boolean') raw.features[k] = patch.features[k];
  }
  if (patch.theme && typeof patch.theme === 'object') {
    raw.theme = { ...(raw.theme || {}) };
    for (const k of ['accentColor', 'accentTextColor']) {
      if (typeof patch.theme[k] === 'string' && COLOR_RE.test(patch.theme[k])) raw.theme[k] = patch.theme[k].toUpperCase();
    }
  }
  if (patch.texts && typeof patch.texts === 'object') {
    raw.texts = { ...(raw.texts || {}) };
    for (const [k, max] of Object.entries(TEXT_KEYS)) {
      if (typeof patch.texts[k] === 'string') raw.texts[k] = patch.texts[k].slice(0, max);
    }
  }
  if (patch.homeSections !== undefined) {
    const sections = sanitizeHomeSections(patch.homeSections);
    if (sections) raw.homeSections = sections;
  }
  if (patch.maintenance && typeof patch.maintenance === 'object') {
    raw.maintenance = { ...(raw.maintenance || {}) };
    if (typeof patch.maintenance.enabled === 'boolean') raw.maintenance.enabled = patch.maintenance.enabled;
    if (typeof patch.maintenance.title === 'string') raw.maintenance.title = patch.maintenance.title.slice(0, 60);
    if (typeof patch.maintenance.message === 'string') raw.maintenance.message = patch.maintenance.message.slice(0, 500);
  }
  if (store) store.setDoc('config', CONFIG_FILE, raw);
  else {
    const tmp = CONFIG_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2));
    fs.renameSync(tmp, CONFIG_FILE);
  }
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


return { loadConfig, isAdmin, isInternalAdmin, internalToken: adminToken, setUserPassword, writeUserPasswordRecord, handleAdminConfig, applyConfigPatch, SOURCES, searchSongs, getLyrics, getCover };
}
