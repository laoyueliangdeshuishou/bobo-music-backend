#!/usr/bin/env node
// Push an "all services" snapshot to the admin panel (primary host).
// Run on the operator's machine, where the local data sources live:
//   node push-snapshot.mjs            collect + push + read back
//   node push-snapshot.mjs --dry-run  print the snapshot, do not push
// Env: PRIMARY_URL (default below), ADMIN_TOKEN or ADMIN_TOKEN_FILE
// (default ../instabox/admin-token.txt), WORKSPACE (default ~/workspace).
// Missing sources become explicit unknowns in the snapshot, never guesses.
// Secrets are read locally and only used as the Bearer header; the
// snapshot itself contains no tokens/keys or personal identifiers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WS = process.env.WORKSPACE || path.join(os.homedir(), 'workspace');
const PRIMARY = (process.env.PRIMARY_URL || 'https://vyjemfb8-express-my-first-app.apps-5.websson.cloud').replace(/\/$/, '');
// Probe URLs inside the snapshot always point at production hosts, even
// when PRIMARY_URL targets a local test server.
const PROBE_PRIMARY = (process.env.PROBE_PRIMARY_URL || 'https://vyjemfb8-express-my-first-app.apps-5.websson.cloud').replace(/\/$/, '');
const BACKUP = (process.env.BACKUP_URL || 'https://8787-agrjzewqxkuglos75h7emni7o4.instabox.tech').replace(/\/$/, '');

function readJSON(rel) {
  try { return JSON.parse(fs.readFileSync(path.join(WS, rel), 'utf8')); } catch { return null; }
}
function readText(rel) {
  try { return fs.readFileSync(path.join(WS, rel), 'utf8'); } catch { return ''; }
}

function collectServers() {
  return [
    { name: 'Uppcoder 主力', note: 'BOBO primary，常驻', healthUrl: PROBE_PRIMARY + '/api/v1/health', metricsUrl: PROBE_PRIMARY + '/api/v1/metrics' },
    { name: 'InstaBox 备用', note: 'BOBO backup，歌词封面库，空闲暂停', healthUrl: BACKUP + '/health', metricsUrl: BACKUP + '/api/v1/metrics' },
    { name: 'Altare 小网站', note: '小网站 + 探针', healthUrl: 'https://ihor.go.altare.global/health', metricsUrl: 'https://ihor.go.altare.global/api/v1/metrics' },
    { name: 'Wispbyte', note: '无公开探针，状态未知；14 天需登录保活', status: '未知' },
    { name: 'E2B 云沙箱', note: '临时沙箱，闲置无占用属正常', status: '未知' },
  ];
}

async function collectSite() {
  const url = process.env.SITE_URL || 'https://navi.go.altare.global/';
  const site = { url, telegramItems: null, latestItemAt: null, note: '条目接口需 ingest key，未接入后台直拉' };
  // Optional: if the operator provides a public/read API, use it.
  if (process.env.SITE_TELEGRAM_API) {
    try {
      const r = await fetch(process.env.SITE_TELEGRAM_API, {
        headers: process.env.SITE_TELEGRAM_KEY ? { Authorization: 'Bearer ' + process.env.SITE_TELEGRAM_KEY } : {},
        signal: AbortSignal.timeout(8000),
      });
      const body = await r.json();
      const items = Array.isArray(body) ? body : body.items;
      if (Array.isArray(items)) {
        site.telegramItems = items.length;
        site.latestItemAt = items.map((i) => i.createdAt || i.date || i.time).filter(Boolean).sort().pop() || null;
        site.note = '';
      }
    } catch { /* stays unknown */ }
  }
  return site;
}

function collectBuilds() {
  const delivered = readJSON('projects/bobo-music/build-monitor/delivered.json');
  const builds = { repo: 'laoyueliangdeshuishou/bobo-music-ios', latestDelivered: null, recentDelivered: [] };
  if (delivered?.delivered_by_sha) {
    const entries = Object.entries(delivered.delivered_by_sha)
      .map(([sha, d]) => ({ sha: sha.slice(0, 7), version: d.version, source: d.source, branch: d.branch, pullRequest: d.pull_request_id ?? null }));
    builds.recentDelivered = entries.slice(-5).reverse();
    builds.latestDelivered = entries[entries.length - 1] || null;
    builds.bitriseQuotaExhausted = !!delivered.bitrise_quota_exhausted;
    builds.circleciQuotaExhausted = !!delivered.circleci_quota_exhausted;
  }
  return builds;
}

function collectAccounts() {
  const accounts = {};
  const checkin = readJSON('goals/altare/hidden_files/checkin-state.json');
  if (checkin) {
    accounts.altare = {
      checkedIn: !!checkin.confirmed, date: checkin.date || null,
      balanceBolts: checkin.balanceBolts ?? null, streakDays: checkin.streakDays ?? null,
      confirmedAt: checkin.confirmedAt || null,
    };
  }
  // Photon credit/renewal are recorded in the goal description; parse the
  // numbers only (never the phone number).
  const photonGoal = readText('goals/photon/GOAL.md');
  const credit = photonGoal.match(/赠金剩\s*\$?([\d.]+)/);
  const renewal = photonGoal.match(/下次续费\s*(\d{4}-\d{2}-\d{2})/);
  if (credit || renewal) {
    accounts.photon = { creditUsd: credit ? Number(credit[1]) : null, renewalDate: renewal ? renewal[1] : null };
  }
  accounts.e2b = { creditNote: '$100 免费额度（记录值）', expires: '2028-01-01' };
  return accounts;
}

const snapshot = {
  updatedAt: new Date().toISOString(),
  servers: collectServers(),
  site: await collectSite(),
  builds: collectBuilds(),
  accounts: collectAccounts(),
};

if (process.argv.includes('--dry-run')) {
  console.log(JSON.stringify(snapshot, null, 2));
  process.exit(0);
}

const token = (process.env.ADMIN_TOKEN || '').trim()
  || (() => { try { return fs.readFileSync(process.env.ADMIN_TOKEN_FILE || path.join(WS, 'projects/bobo-music/backend/instabox/admin-token.txt'), 'utf8').trim(); } catch { return ''; } })();
if (!token) { console.error('no admin token: set ADMIN_TOKEN or ADMIN_TOKEN_FILE'); process.exit(2); }

const push = await fetch(PRIMARY + '/api/v1/admin/snapshot', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
  body: JSON.stringify(snapshot),
  signal: AbortSignal.timeout(15000),
});
const pushBody = await push.json().catch(() => ({}));
if (!push.ok) { console.error('push failed', push.status, pushBody.error || ''); process.exit(1); }
console.log('snapshot pushed, receivedAt', pushBody.receivedAt);

const back = await fetch(PRIMARY + '/api/v1/admin/overview', {
  headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(20000),
});
const overview = await back.json().catch(() => ({}));
const snap = overview.snapshot || {};
console.log('readback: servers', snap.servers?.length ?? 0,
  '| latest IPA', snap.builds?.latestDelivered?.version ?? 'unknown',
  '| altare bolts', snap.accounts?.altare?.balanceBolts ?? 'unknown',
  '| live probes', (overview.live?.servers || []).map((s) => s.name + '=' + (s.online === null ? 'n/a' : s.online)).join(', '));
