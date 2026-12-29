import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { send, readBodyJSON } from './util.mjs';

// Library sync: full lyrics + covers, persistent under library/ (backup role).
export function createLibrary({ root, store }) {
const ROOT = root;
// ---- library sync: lyrics + covers, persistent on /data (no 24h cache) ----
// Layout under library/:
//   songs.json            latest synced song list {updatedAt, songs:{id:{...}}}
//   queue.json            persistent fetch queue {jobs:[...]}
//   lyrics/<id>.json      fetched lyrics {id,synced,plain,source,hash,updatedAt,missing?}
//   covers/520/<key>.jpg  covers/800/<key>.jpg   (key = sha1(coverUrl)[:16])
//   covers/meta.json      {key:{coverUrl,hash520,size520,hash800,size800,updatedAt}}
//   overrides/lyrics/<id>.json, overrides/covers/{520,800}/<key>.jpg  (manual fixes win)
const LIB_DIR = path.join(ROOT, 'library');
const LIB_LYRICS_DIR = path.join(LIB_DIR, 'lyrics');
const LIB_COVERS_DIR = path.join(LIB_DIR, 'covers');
const LIB_OVERRIDE_LYRICS_DIR = path.join(LIB_DIR, 'overrides', 'lyrics');
const LIB_OVERRIDE_COVERS_DIR = path.join(LIB_DIR, 'overrides', 'covers');
for (const d of [LIB_DIR, LIB_LYRICS_DIR, path.join(LIB_COVERS_DIR, '520'), path.join(LIB_COVERS_DIR, '800'),
                 LIB_OVERRIDE_LYRICS_DIR, path.join(LIB_OVERRIDE_COVERS_DIR, '520'), path.join(LIB_OVERRIDE_COVERS_DIR, '800')]) {
  fs.mkdirSync(d, { recursive: true });
}

function readJSONFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJSONAtomic(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}
function writeFileAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
const sha256hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const coverKeyFor = (coverUrl) => crypto.createHash('sha1').update(String(coverUrl)).digest('hex').slice(0, 16);
const lyricHashFor = (synced, plain) => sha256hex((synced || '') + '\n' + (plain || ''));
const isSongId = (v) => Number.isInteger(v) && v > 0 && v < 1e13;
function validCoverUrl(u) {
  if (typeof u !== 'string' || u.length > 500) return false;
  try {
    const url = new URL(u);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      (url.hostname === 'music.126.net' || url.hostname.endsWith('.music.126.net'));
  } catch { return false; }
}

// in-memory state, persisted to library/*.json
let libSongs = {};        // id -> {id,name,artist,album,albumId,coverUrl,coverKey,durationSec}
let libQueue = [];        // jobs {type,id?,coverKey?,coverUrl?,attempts,nextAt,lastError?}
let coverMeta = {};       // coverKey -> {coverUrl,hash520,size520,hash800,size800,updatedAt}
const lyricIndex = {};    // id -> {hash,source,missing,updatedAt,override}
const overrideCovers = {}; // '520:<key>' -> {hash,size}

function loadLibraryState() {
  // Index data (songs / cover meta / queue) lives in SQLite when available,
  // mirrored to the legacy JSON files; lyric bodies and cover images stay
  // as files, their metadata index is written to SQLite after the scan.
  if (store) {
    libSongs = store.getMap('library-songs', path.join(LIB_DIR, 'songs.json'), (d) => d.songs);
    libQueue = store.getList('library-queue', path.join(LIB_DIR, 'queue.json'));
    // queue.json wraps jobs as {jobs:[...]}; getList import expects a bare
    // array, so fall back to the wrapped file on first migration.
    if (!libQueue.length) {
      const qf = readJSONFile(path.join(LIB_DIR, 'queue.json'), null);
      if (qf && Array.isArray(qf.jobs) && qf.jobs.length) {
        libQueue = qf.jobs;
        store.setList('library-queue', path.join(LIB_DIR, 'queue.json'), libQueue, jobKey, { mirrorItems: { jobs: libQueue } });
      }
    }
    coverMeta = store.getMap('library-cover-meta', path.join(LIB_COVERS_DIR, 'meta.json'));
  } else {
    const songsFile = readJSONFile(path.join(LIB_DIR, 'songs.json'), null);
    if (songsFile && songsFile.songs) libSongs = songsFile.songs;
    const queueFile = readJSONFile(path.join(LIB_DIR, 'queue.json'), null);
    if (queueFile && Array.isArray(queueFile.jobs)) libQueue = queueFile.jobs;
    coverMeta = readJSONFile(path.join(LIB_COVERS_DIR, 'meta.json'), {}) || {};
  }
  // index fetched lyrics
  for (const f of fs.readdirSync(LIB_LYRICS_DIR)) {
    const m = f.match(/^(\d+)\.json$/); if (!m) continue;
    const rec = readJSONFile(path.join(LIB_LYRICS_DIR, f), null);
    if (rec) lyricIndex[m[1]] = { hash: rec.hash, source: rec.source, missing: !!rec.missing, updatedAt: rec.updatedAt, override: false };
  }
  // overrides win over fetched lyrics
  for (const f of fs.readdirSync(LIB_OVERRIDE_LYRICS_DIR)) {
    const m = f.match(/^(\d+)\.json$/); if (!m) continue;
    const rec = readJSONFile(path.join(LIB_OVERRIDE_LYRICS_DIR, f), null);
    if (rec) lyricIndex[m[1]] = { hash: rec.hash || lyricHashFor(rec.synced, rec.plain), source: rec.source || 'override', missing: false, updatedAt: rec.updatedAt || null, override: true };
  }
  for (const size of ['520', '800']) {
    for (const f of fs.readdirSync(path.join(LIB_OVERRIDE_COVERS_DIR, size))) {
      const m = f.match(/^([0-9a-f]{16})\.jpg$/); if (!m) continue;
      const data = fs.readFileSync(path.join(LIB_OVERRIDE_COVERS_DIR, size, f));
      overrideCovers[size + ':' + m[1]] = { hash: sha256hex(data), size: data.length };
    }
  }
  // drop queue jobs already satisfied (restart / manual override)
  libQueue = libQueue.filter((j) => !jobSatisfied(j));
  persistLyricIndex();
}
function persistLyricIndex() {
  if (!store) return;
  try { store.setMap('library-lyric-index', null, lyricIndex, { mirror: false }); } catch {}
}
function jobKey(j) { return j.type === 'lyrics' ? 'lyrics:' + j.id : j.type + ':' + j.coverKey; }
function jobSatisfied(j) {
  if (j.type === 'lyrics') { const r = lyricIndex[j.id]; return !!r && (!r.missing || Date.now() - Date.parse(r.updatedAt || 0) < 7 * 86400e3); }
  const size = j.type === 'cover520' ? '520' : '800';
  if (overrideCovers[size + ':' + j.coverKey]) return true;
  const meta = coverMeta[j.coverKey];
  return !!(meta && meta['hash' + size]);
}
let saveTimers = {};
function saveDebounced(name, fn) {
  if (saveTimers[name]) return;
  saveTimers[name] = setTimeout(() => { saveTimers[name] = null; try { fn(); } catch {} }, 2000);
}
const saveSongs = () => store
  ? store.setMap('library-songs', path.join(LIB_DIR, 'songs.json'), libSongs, { mirrorObj: { updatedAt: new Date().toISOString(), songs: libSongs } })
  : writeJSONAtomic(path.join(LIB_DIR, 'songs.json'), { updatedAt: new Date().toISOString(), songs: libSongs });
const saveQueue = () => store
  ? store.setList('library-queue', path.join(LIB_DIR, 'queue.json'), libQueue, jobKey, { mirrorItems: { jobs: libQueue } })
  : writeJSONAtomic(path.join(LIB_DIR, 'queue.json'), { jobs: libQueue });
const saveCoverMeta = () => store
  ? store.setMap('library-cover-meta', path.join(LIB_COVERS_DIR, 'meta.json'), coverMeta)
  : writeJSONAtomic(path.join(LIB_COVERS_DIR, 'meta.json'), coverMeta);
const queueSaveSoon = () => saveDebounced('queue', saveQueue);
const coverMetaSaveSoon = () => saveDebounced('coverMeta', saveCoverMeta);

function enqueue(job) {
  if (jobSatisfied(job)) return false;
  const key = jobKey(job);
  if (libQueue.some((j) => jobKey(j) === key)) return false;
  libQueue.push({ ...job, attempts: 0, nextAt: Date.now() });
  queueSaveSoon();
  kickWorker();
  return true;
}

// ---- fetchers ----
async function fetchWithTimeout(url, opts = {}, timeoutMs = 15000) {
  return fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
}
function plainFromSynced(synced) {
  return (synced || '').split('\n')
    .map((line) => line.replace(/^(\[[^\]]*\])+/, '').trim())
    .filter(Boolean).join('\n');
}
async function fetchNeteaseLyrics(id) {
  const r = await fetchWithTimeout(`https://music.163.com/api/song/lyric?id=${id}&lv=-1&kv=-1&tv=-1`,
    { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.163.com/' } });
  if (!r.ok) throw new Error('netease_lyric_' + r.status);
  const data = await r.json();
  const synced = (data.lrc && data.lrc.lyric) || '';
  if (data.nolyric || !synced.trim()) return null;
  return { synced, plain: plainFromSynced(synced), source: 'netease' };
}
async function fetchLrclibLyrics(song) {
  const headers = { 'User-Agent': 'BOBO-MUSIC-backend/0.2' };
  const params = new URLSearchParams({ track_name: song.name || '', artist_name: song.artist || '' });
  if (song.album) params.set('album_name', song.album);
  if (song.durationSec) params.set('duration', String(Math.round(song.durationSec)));
  let track = null;
  const r = await fetchWithTimeout('https://lrclib.net/api/get?' + params, { headers });
  if (r.ok) track = await r.json();
  else if (r.status !== 404) throw new Error('lrclib_' + r.status);
  if (!track || (!track.syncedLyrics && !track.plainLyrics)) {
    const sp = new URLSearchParams({ track_name: song.name || '', artist_name: song.artist || '' });
    const sr = await fetchWithTimeout('https://lrclib.net/api/search?' + sp, { headers });
    if (!sr.ok) throw new Error('lrclib_search_' + sr.status);
    const list = await sr.json();
    track = Array.isArray(list) ? (list.find((x) => x.syncedLyrics) || list[0]) : null;
  }
  if (!track || track.instrumental || (!track.syncedLyrics && !track.plainLyrics)) return null;
  const synced = track.syncedLyrics || '';
  return { synced, plain: track.plainLyrics || plainFromSynced(synced), source: 'lrclib' };
}
async function processLyricsJob(job) {
  const song = libSongs[job.id] || { id: job.id };
  let rec = null;
  try { rec = await fetchNeteaseLyrics(job.id); }
  catch (e) { rec = await fetchLrclibLyrics(song); if (!rec) throw e; }
  if (!rec) rec = await fetchLrclibLyrics(song);
  const now = new Date().toISOString();
  const out = rec
    ? { id: job.id, synced: rec.synced, plain: rec.plain, source: rec.source, hash: lyricHashFor(rec.synced, rec.plain), updatedAt: now, override: false }
    : { id: job.id, synced: '', plain: '', source: 'none', hash: lyricHashFor('', ''), updatedAt: now, override: false, missing: true };
  writeJSONAtomic(path.join(LIB_LYRICS_DIR, job.id + '.json'), out);
  if (!(lyricIndex[job.id] && lyricIndex[job.id].override)) {
    lyricIndex[job.id] = { hash: out.hash, source: out.source, missing: !!out.missing, updatedAt: now, override: false };
    persistLyricIndex();
  }
}
async function processCoverJob(job) {
  const size = job.type === 'cover520' ? '520' : '800';
  if (!validCoverUrl(job.coverUrl)) throw new Error('bad_cover_url');
  const url = new URL(job.coverUrl);
  url.protocol = 'https:';
  url.searchParams.set('param', size + 'y' + size);
  const r = await fetchWithTimeout(url.toString(),
    { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.163.com/' } }, 30000);
  if (!r.ok) throw new Error('cover_' + r.status);
  const data = Buffer.from(await r.arrayBuffer());
  if (!data.length || data.length > 8 * 1024 * 1024) throw new Error('cover_size_' + data.length);
  const isJpeg = data[0] === 0xff && data[1] === 0xd8;
  const isPng = data[0] === 0x89 && data[1] === 0x50;
  if (!isJpeg && !isPng) throw new Error('cover_not_image');
  writeFileAtomic(path.join(LIB_COVERS_DIR, size, job.coverKey + '.jpg'), data);
  const meta = coverMeta[job.coverKey] || { coverUrl: job.coverUrl };
  meta.coverUrl = job.coverUrl;
  meta['hash' + size] = sha256hex(data);
  meta['size' + size] = data.length;
  meta.updatedAt = new Date().toISOString();
  coverMeta[job.coverKey] = meta;
  coverMetaSaveSoon();
}

// ---- queue worker: concurrency 4, exponential backoff, max 8 attempts ----
const LIB_CONCURRENCY = 4;
const activeJobs = new Set();
let workerTimer = null;
function kickWorker() {
  if (workerTimer) return;
  workerTimer = setInterval(runWorker, 500);
  runWorker();
}
function runWorker() {
  const now = Date.now();
  for (const job of libQueue) {
    if (activeJobs.size >= LIB_CONCURRENCY) break;
    const key = jobKey(job);
    if (activeJobs.has(key) || (job.nextAt && job.nextAt > now)) continue;
    activeJobs.add(key);
    (async () => {
      try {
        if (job.type === 'lyrics') await processLyricsJob(job);
        else await processCoverJob(job);
        libQueue = libQueue.filter((j) => j !== job);
      } catch (e) {
        job.attempts = (job.attempts || 0) + 1;
        job.lastError = String(e.message || e).slice(0, 200);
        if (job.attempts >= 8) libQueue = libQueue.filter((j) => j !== job);
        else job.nextAt = Date.now() + Math.min(3600, 30 * 2 ** job.attempts) * 1000;
      } finally {
        activeJobs.delete(key);
        queueSaveSoon();
      }
    })();
  }
  if (!libQueue.length && !activeJobs.size && workerTimer) { clearInterval(workerTimer); workerTimer = null; }
}

// ---- library helpers / endpoints ----
function libraryCounts() {
  const songs = Object.values(libSongs);
  const coverKeys = new Set(songs.map((s) => s.coverKey).filter(Boolean));
  let readyLyrics = 0, missingLyrics = 0;
  for (const s of songs) {
    const r = lyricIndex[s.id];
    if (r && !r.missing) readyLyrics++;
    else if (r && r.missing) missingLyrics++;
  }
  let ready520 = 0, ready800 = 0;
  for (const key of coverKeys) {
    if (overrideCovers['520:' + key] || (coverMeta[key] && coverMeta[key].hash520)) ready520++;
    if (overrideCovers['800:' + key] || (coverMeta[key] && coverMeta[key].hash800)) ready800++;
  }
  return { total: songs.length, uniqueCovers: coverKeys.size, readyLyrics, missingLyrics, ready520, ready800 };
}
function libDirBytes(dir) {
  let sum = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      try { sum += e.isDirectory() ? libDirBytes(fp) : fs.statSync(fp).size; } catch {}
    }
  } catch {}
  return sum;
}
// stricter limit for sync-list: 10/min/IP
const syncHits = new Map();
function syncRateLimited(ip) {
  const now = Date.now();
  const arr = (syncHits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now); syncHits.set(ip, arr);
  return arr.length > 10;
}

async function handleLibrarySyncList(req, res) {
  if (syncRateLimited(req.socket.remoteAddress || 'unknown')) return send(res, 429, { error: 'rate_limited' });
  const body = await readBodyJSON(req, 10 * 1024 * 1024);
  if (!Array.isArray(body.songs)) return send(res, 400, { error: 'missing_songs' });
  if (body.songs.length > 6000) return send(res, 400, { error: 'too_many_songs', max: 6000 });
  const next = {}; let rejected = 0;
  for (const s of body.songs) {
    if (!s || !isSongId(s.id) || !validCoverUrl(s.coverUrl)) { rejected++; continue; }
    next[s.id] = {
      id: s.id,
      name: String(s.name || '').slice(0, 300),
      artist: String(s.artist || '').slice(0, 300),
      album: String(s.album || '').slice(0, 300),
      albumId: isSongId(s.albumId) ? s.albumId : 0,
      coverUrl: s.coverUrl,
      coverKey: coverKeyFor(s.coverUrl),
      durationSec: Number.isFinite(s.durationSec) ? s.durationSec : null,
    };
  }
  if (!Object.keys(next).length && body.songs.length) return send(res, 400, { error: 'all_rejected', rejected });
  libSongs = next;
  saveSongs();
  let queued = 0;
  const seenCovers = new Set();
  for (const s of Object.values(libSongs)) {
    if (enqueue({ type: 'lyrics', id: s.id })) queued++;
    if (!seenCovers.has(s.coverKey)) {
      seenCovers.add(s.coverKey);
      if (enqueue({ type: 'cover520', coverKey: s.coverKey, coverUrl: s.coverUrl })) queued++;
      if (enqueue({ type: 'cover800', coverKey: s.coverKey, coverUrl: s.coverUrl })) queued++;
    }
  }
  const c = libraryCounts();
  return send(res, 200, { ok: true, total: c.total, rejected, queued, queueLength: libQueue.length,
    ready: { lyrics: c.readyLyrics, covers520: c.ready520, covers800: c.ready800, uniqueCovers: c.uniqueCovers, missingLyrics: c.missingLyrics } });
}

async function handleLibraryDiff(req, res) {
  const body = await readBodyJSON(req, 10 * 1024 * 1024);
  const clientLyrics = (body.lyrics && typeof body.lyrics === 'object') ? body.lyrics : {};
  const clientCovers = (body.covers520 && typeof body.covers520 === 'object') ? body.covers520 : {};
  const lyrics = [], pendingLyrics = [];
  const firstSongByCover = {};
  for (const s of Object.values(libSongs)) {
    if (!firstSongByCover[s.coverKey]) firstSongByCover[s.coverKey] = s.id;
    const r = lyricIndex[s.id];
    if (r && !r.missing) { if (clientLyrics[s.id] !== r.hash) lyrics.push(s.id); }
    else if (!r) pendingLyrics.push(s.id);
  }
  const covers520 = [], pendingCovers = [];
  for (const [key, songId] of Object.entries(firstSongByCover)) {
    const ov = overrideCovers['520:' + key];
    const meta = coverMeta[key];
    const hash = ov ? ov.hash : meta && meta.hash520;
    const size = ov ? ov.size : meta && meta.size520;
    if (hash) {
      if (clientCovers[key] !== hash) covers520.push({ songId, coverKey: key, hash, size, url: `/api/v1/library/covers/520/${key}.jpg` });
    } else pendingCovers.push(key);
  }
  const c = libraryCounts();
  return send(res, 200, { ok: true, lyrics, covers520,
    pending: { lyrics: pendingLyrics, covers520: pendingCovers },
    counts: { lyrics: lyrics.length, covers520: covers520.length, total: c.total, readyLyrics: c.readyLyrics,
      readyCovers520: c.ready520, readyCovers800: c.ready800, missingLyrics: c.missingLyrics, queueLength: libQueue.length } });
}

async function handleLibraryLyricsBundle(req, res) {
  const body = await readBodyJSON(req, 256 * 1024);
  if (!Array.isArray(body.ids)) return send(res, 400, { error: 'missing_ids' });
  if (body.ids.length > 500) return send(res, 400, { error: 'too_many_ids', max: 500 });
  const lyrics = {}, missing = [];
  for (const id of body.ids) {
    if (!isSongId(id)) { missing.push(id); continue; }
    const idx = lyricIndex[id];
    if (!idx || idx.missing) { missing.push(id); continue; }
    const file = idx.override
      ? path.join(LIB_OVERRIDE_LYRICS_DIR, id + '.json')
      : path.join(LIB_LYRICS_DIR, id + '.json');
    const rec = readJSONFile(file, null);
    if (!rec) { missing.push(id); continue; }
    lyrics[id] = { synced: rec.synced || '', plain: rec.plain || '', source: rec.source || 'netease',
      hash: idx.hash, updatedAt: rec.updatedAt || idx.updatedAt, override: !!idx.override };
  }
  return send(res, 200, { ok: true, lyrics, missing });
}

function handleLibraryCover(req, res, size, key) {
  const ov = overrideCovers[size + ':' + key];
  const file = ov ? path.join(LIB_OVERRIDE_COVERS_DIR, size, key + '.jpg')
                  : path.join(LIB_COVERS_DIR, size, key + '.jpg');
  const meta = coverMeta[key];
  const hash = ov ? ov.hash : meta && meta['hash' + size];
  if (!hash || !fs.existsSync(file)) return send(res, 404, { error: 'cover_not_ready' });
  const etag = '"' + hash + '"';
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); return res.end(); }
  const data = fs.readFileSync(file);
  res.writeHead(200, {
    'Content-Type': 'image/jpeg',
    'Content-Length': data.length,
    ETag: etag,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Access-Control-Allow-Origin': '*',
  });
  return res.end(req.method === 'HEAD' ? undefined : data);
}

function statusObject() {
  const c = libraryCounts();
  return { ok: true, total: c.total, uniqueCovers: c.uniqueCovers,
    ready: { lyrics: c.readyLyrics, covers520: c.ready520, covers800: c.ready800 },
    missing: { lyrics: c.missingLyrics, covers520: c.uniqueCovers - c.ready520, covers800: c.uniqueCovers - c.ready800 },
    queueLength: libQueue.length, activeJobs: activeJobs.size,
    diskBytes: libDirBytes(LIB_DIR), updatedAt: new Date().toISOString() };
}
function handleLibraryStatus(req, res) { return send(res, 200, statusObject()); }

// Admin lyric fix: read current (override wins) / write override.
function getLyric(id) {
  const idx = lyricIndex[id];
  if (!idx || idx.missing) return null;
  const file = idx.override ? path.join(LIB_OVERRIDE_LYRICS_DIR, id + '.json')
                            : path.join(LIB_LYRICS_DIR, id + '.json');
  const rec = readJSONFile(file, null);
  if (!rec) return null;
  return { synced: rec.synced || '', plain: rec.plain || '', source: rec.source || 'netease',
    hash: idx.hash, updatedAt: rec.updatedAt || idx.updatedAt, override: !!idx.override };
}
function setLyricOverride(id, synced, plain) {
  const rec = { id, synced, plain: plain || plainFromSynced(synced), source: 'override',
    hash: lyricHashFor(synced, plain || plainFromSynced(synced)), updatedAt: new Date().toISOString() };
  writeJSONAtomic(path.join(LIB_OVERRIDE_LYRICS_DIR, id + '.json'), rec);
  lyricIndex[id] = { hash: rec.hash, source: 'override', missing: false, updatedAt: rec.updatedAt, override: true };
  persistLyricIndex();
  libQueue = libQueue.filter((j) => !(j.type === 'lyrics' && j.id === id));
  queueSaveSoon();
  return { synced: rec.synced, plain: rec.plain, source: rec.source, hash: rec.hash, updatedAt: rec.updatedAt, override: true };
}


loadLibraryState();
if (libQueue.length) kickWorker();
setInterval(() => { try { saveQueue(); saveCoverMeta(); } catch {} }, 30000).unref();
return { handleLibrarySyncList, handleLibraryDiff, handleLibraryLyricsBundle, handleLibraryCover, handleLibraryStatus, statusObject, getLyric, setLyricOverride };
}
