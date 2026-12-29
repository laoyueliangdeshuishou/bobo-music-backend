#!/usr/bin/env node
// BOBO backend monitor: checks both hosts, reports only changes.
// Usage:
//   PRIMARY_URL=https://... BACKUP_URL=https://... node monitor.mjs
//   node monitor.mjs --primary <url> --backup <url> [--state <file>]
// Exit 0 = all healthy (silent). Exit 1 = a problem exists; newly appeared
// problems and recoveries are printed in plain language, repeats stay silent
// (state file dedupe). Suggested cadence: every 15 minutes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function arg(name) { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : ''; }
function urlFromFile(name) {
  try { const v = fs.readFileSync(path.join(ROOT, name), 'utf8').trim(); return /^https?:\/\//.test(v) ? v : ''; }
  catch { return ''; }
}
const PRIMARY = (arg('primary') || process.env.PRIMARY_URL || urlFromFile('primary-url.txt')).replace(/\/$/, '');
const BACKUP = (arg('backup') || process.env.BACKUP_URL || urlFromFile('backup-url.txt') || urlFromFile('peer-url.txt')).replace(/\/$/, '');
const STATE_FILE = arg('state') || process.env.MONITOR_STATE || path.join(ROOT, 'monitor-state.json');
const QUEUE_STUCK_MIN = Number(process.env.MONITOR_QUEUE_STUCK_MIN || 30);
const TG_PENDING_MAX = Number(process.env.MONITOR_TG_PENDING_MAX || 20);

async function getJSON(url, timeoutMs = 15000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

const problems = new Map(); // key -> plain-language text
let library = null;

if (!PRIMARY) problems.set('primary-unconfigured', '主力后端地址没配置，监控查不了');
else {
  try {
    const h = await getJSON(PRIMARY + '/api/v1/health');
    if (!h.ok || h.role !== 'primary') problems.set('primary-health', '主力后端健康检查异常');
    else {
      if (!h.tgBot?.tokenConfigured) problems.set('tg-token', 'Telegram 机器人钥匙没配，转发秒存和清理会停');
      if (!h.tgBot?.cleanupEnabled) problems.set('tg-cleanup', 'Telegram 自动清理没开');
      if (!h.photonSms?.secretConfigured) problems.set('photon-secret', 'Photon 短信密钥没配，验证码收不到');
    }
  } catch (e) { problems.set('primary-down', '主力后端连不上（' + (e.message || e) + '），公告、Telegram、Photon 都受影响'); }
  try {
    const q = await getJSON(PRIMARY + '/api/v1/tg-queue/count');
    if (q.pending > TG_PENDING_MAX) problems.set('tg-queue', `Telegram 待同步积压 ${q.pending} 条，转发可能没进小网站`);
  } catch { if (!problems.has('primary-down')) problems.set('tg-queue-check', 'Telegram 队列查不到'); }
}

if (!BACKUP) problems.set('backup-unconfigured', '备用后端地址没配置，监控查不了');
else {
  try {
    const h = await getJSON(BACKUP + '/health', 30000);
    if (!h.ok || h.role !== 'backup') problems.set('backup-health', '备用后端健康检查异常');
  } catch (e) { problems.set('backup-down', '备用后端连不上（' + (e.message || e) + '），歌词封面同步会暂停（App 本地缓存还能用）'); }
  try {
    library = await getJSON(BACKUP + '/api/v1/library/status', 30000);
    const missingLimit = Math.max(50, Math.round(library.total * 0.2));
    if (library.total > 0 && library.missing.lyrics > missingLimit)
      problems.set('library-missing', `缺歌词 ${library.missing.lyrics} 首（共 ${library.total} 首），偏多`);
    if (library.total > 0 && library.queueLength === 0 && library.ready.covers520 < library.uniqueCovers)
      problems.set('library-covers', `520 封面还差 ${library.uniqueCovers - library.ready.covers520} 张且队列已空，可能抓取失败`);
  } catch { if (!problems.has('backup-down')) problems.set('library-check', '歌词封面库状态查不到'); }
}

// queue stuck detection via state
let state = { problems: {}, queue: null };
try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
const now = Date.now();
if (library) {
  const q = library.queueLength;
  if (q > 0) {
    if (!state.queue || q < state.queue.length) state.queue = { length: q, since: now };
    else if (now - state.queue.since > QUEUE_STUCK_MIN * 60000)
      problems.set('library-queue-stuck', `歌词封面抓取队列卡在 ${q} 个超过 ${QUEUE_STUCK_MIN} 分钟没降`);
  } else state.queue = null;
}

const prev = state.problems || {};
const lines = [];
for (const [key, text] of problems) if (!prev[key]) lines.push('⚠️ ' + text);
for (const key of Object.keys(prev)) if (!problems.has(key)) lines.push('✅ 已恢复：' + prev[key]);
state.problems = Object.fromEntries(problems);
try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); } catch {}
if (lines.length) console.log(lines.join('\n'));
process.exit(problems.size ? 1 : 0);
