import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

// Storage layer (phase 3): SQLite via Node's built-in node:sqlite when
// available, JSON files otherwise. Zero dependencies either way.
//
// Model: SQLite is the primary store; every write is ALSO mirrored to the
// legacy JSON file (atomic tmp+rename). That keeps three things true:
//   1. Rollback = run the old code, it reads the mirrored JSON as before.
//   2. backup.sh keeps working on the same paths (plus bobo.db itself).
//   3. If a host's Node lacks node:sqlite, behaviour is exactly the old
//      file behaviour (capability probe + file fallback, no native deps).
// On first start with an empty database, existing JSON files are imported
// and left in place (never deleted).
//
// Collections:
//   docs  (name -> JSON object)   config, admin-snapshot
//   lists (name -> ordered items) tg-queue, photon-queue, tg-bot-messages,
//                                 library-queue
//   maps  (name -> id -> object)  library-songs, library-cover-meta,
//                                 library-lyric-index
export function createStore({ root }) {
  const ROOT = root;
  const DB_FILE = path.join(ROOT, 'bobo.db');
  let db = null;
  let sqliteError = null;
  try {
    const require = createRequire(import.meta.url);
    // node:sqlite is still flagged experimental on Node 22 and prints a
    // warning on load; silence just that load so server logs stay clean.
    const origEmitWarning = process.emitWarning;
    process.emitWarning = () => {};
    let sqlite;
    try { sqlite = require('node:sqlite'); } finally { process.emitWarning = origEmitWarning; }
    db = new sqlite.DatabaseSync(DB_FILE);
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS docs (name TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lists (name TEXT NOT NULL, seq INTEGER NOT NULL, item_id TEXT, json TEXT NOT NULL, PRIMARY KEY (name, seq));
      CREATE TABLE IF NOT EXISTS maps (name TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (name, id));
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  } catch (e) {
    sqliteError = String(e && e.message || e);
    try { if (db) db.close(); } catch {}
    db = null;
  }

  const mode = db ? 'sqlite' : 'file';
  if (!db) console.log(`store: node:sqlite unavailable (${sqliteError}), using JSON files`);

  function readJSONFile(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }
  function writeJSONAtomic(file, obj) {
    const tmp = file + '.tmp';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, file);
  }
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

  function metaGet(key) {
    if (!db) return null;
    const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key);
    return row ? row.value : null;
  }
  function metaSet(key, value) {
    if (!db) return;
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
  }

  // ---- docs (single JSON object, e.g. config) ----
  // External edits of the mirrored file are honoured: if the file content
  // hash differs from the hash we last mirrored/imported, the file wins and
  // is re-imported (same "edit config.json, no restart" behaviour as before).
  function getDoc(name, file, fallback) {
    if (!db) return readJSONFile(file, fallback);
    const row = db.prepare('SELECT json FROM docs WHERE name=?').get(name);
    let fileRaw = null;
    try { fileRaw = fs.readFileSync(file, 'utf8'); } catch {}
    if (fileRaw !== null && sha(fileRaw) !== metaGet('docfile:' + name)) {
      try {
        const parsed = JSON.parse(fileRaw);
        setDoc(name, file, parsed, { mirror: false });
        metaSet('docfile:' + name, sha(fileRaw));
        return parsed;
      } catch { /* unparseable external edit: keep DB value */ }
    }
    if (row) { try { return JSON.parse(row.json); } catch { return fallback; } }
    return fallback;
  }
  function setDoc(name, file, obj, { mirror = true } = {}) {
    if (db) {
      db.prepare('INSERT INTO docs(name,json,updated_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at')
        .run(name, JSON.stringify(obj), new Date().toISOString());
    }
    if (mirror && file) {
      writeJSONAtomic(file, obj);
      if (db) { try { metaSet('docfile:' + name, sha(fs.readFileSync(file, 'utf8'))); } catch {} }
    }
    return obj;
  }

  // ---- lists (ordered items) ----
  function getList(name, file) {
    if (!db) { const d = readJSONFile(file, []); return Array.isArray(d) ? d : []; }
    const rows = db.prepare('SELECT json FROM lists WHERE name=? ORDER BY seq').all(name);
    if (rows.length) return rows.map((r) => JSON.parse(r.json));
    if (!metaGet('listinit:' + name)) {
      const d = readJSONFile(file, null);
      if (Array.isArray(d) && d.length) { setList(name, file, d, () => null, { mirror: false }); return d; }
      metaSet('listinit:' + name, '1');
    }
    return [];
  }
  function setList(name, file, items, idOf = () => null, { mirror = true, mirrorItems = null } = {}) {
    if (db) {
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM lists WHERE name=?').run(name);
        const ins = db.prepare('INSERT INTO lists(name,seq,item_id,json) VALUES(?,?,?,?)');
        items.forEach((item, i) => ins.run(name, i, idOf(item) != null ? String(idOf(item)) : null, JSON.stringify(item)));
        db.exec('COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
      metaSet('listinit:' + name, '1');
    }
    if (mirror && file) writeJSONAtomic(file, mirrorItems || items);
    return items;
  }

  // ---- maps (id -> object) ----
  function getMap(name, file, extract = (d) => d) {
    if (!db) { const d = readJSONFile(file, null); return (d && extract(d)) || {}; }
    const rows = db.prepare('SELECT id, json FROM maps WHERE name=?').all(name);
    if (rows.length) {
      const out = {};
      for (const r of rows) out[r.id] = JSON.parse(r.json);
      return out;
    }
    if (!metaGet('mapinit:' + name)) {
      const d = readJSONFile(file, null);
      const map = d && extract(d);
      if (map && Object.keys(map).length) { setMap(name, null, map, { mirror: false }); return map; }
      metaSet('mapinit:' + name, '1');
    }
    return {};
  }
  function setMap(name, file, map, { mirror = true, mirrorObj = null } = {}) {
    if (db) {
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM maps WHERE name=?').run(name);
        const ins = db.prepare('INSERT INTO maps(name,id,json) VALUES(?,?,?)');
        for (const [id, v] of Object.entries(map)) ins.run(name, String(id), JSON.stringify(v));
        db.exec('COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
      metaSet('mapinit:' + name, '1');
    }
    if (mirror && file) writeJSONAtomic(file, mirrorObj || map);
    return map;
  }

  function info() {
    let dbBytes = 0;
    try { dbBytes = fs.statSync(DB_FILE).size; } catch {}
    return { mode, nodeVersion: process.version, dbBytes, ...(sqliteError ? { sqliteError } : {}) };
  }

  return { mode, dbFile: DB_FILE, getDoc, setDoc, getList, setList, getMap, setMap, info, readJSONFile, writeJSONAtomic };
}
