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
import { execFileSync } from 'node:child_process';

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
    { name: 'Altare Yu网', note: 'Yu网 + 探针', healthUrl: 'https://ihor.go.altare.global/health', metricsUrl: 'https://ihor.go.altare.global/api/v1/metrics' },
    { name: 'Wispbyte', note: '无公开探针，状态未知；14 天需登录保活', status: '未知' },
    { name: 'E2B 云沙箱', note: '临时沙箱，闲置无占用属正常', status: '未知' },
  ];
}

async function collectSite() {
  const url = process.env.SITE_URL || 'https://yuzi1225.cc.cd/';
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
  builds.codemagic = collectCodemagic();
  builds.bitrise = collectBitrise();
  builds.circleci = collectCircleci();
  builds.recentIpas = collectRecentIpas(delivered);
  return builds;
}

// Codemagic free tier: 250 macOS minutes/month. No usage endpoint in the
// helper, so sum this month's build durations (createdAt -> finishedAt).
function collectCodemagic() {
  try {
    const helper = path.join(WS, 'custom-connectors/custom.codemagic/bin/codemagic.py');
    const out = execFileSync('python3', [helper, 'builds', '--app-id', '6b2b1482e94bff2ec36311a3', '--limit', '100'],
      { encoding: 'utf8', timeout: 30000 });
    const builds = JSON.parse(out).builds || [];
    const now = new Date();
    const month = builds.filter((b) => {
      const d = new Date(b.createdAt);
      return d.getUTCFullYear() === now.getUTCFullYear() && d.getUTCMonth() === now.getUTCMonth();
    });
    const minutes = month.reduce((sum, b) => {
      if (!b.finishedAt) return sum;
      return sum + Math.max(0, (new Date(b.finishedAt) - new Date(b.createdAt)) / 60000);
    }, 0);
    const latest = builds[0] || null;
    return {
      monthMinutes: Math.round(minutes),
      monthLimit: 250,
      monthBuilds: month.length,
      latest: latest ? { index: latest.index, status: latest.status, branch: latest.branch, createdAt: latest.createdAt } : null,
    };
  } catch { return null; }
}

// Run a python helper module's read function and parse its JSON stdout.
function pyHelper(rel, code) {
  const helper = path.join(WS, rel);
  const out = execFileSync('python3', ['-c',
    'import importlib.util,json,sys;' +
    'spec=importlib.util.spec_from_file_location("h",sys.argv[1]);' +
    'm=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);' +
    code, helper], { encoding: 'utf8', timeout: 40000 });
  return JSON.parse(out);
}
function thisMonth(iso) {
  const d = new Date(iso), now = new Date();
  return d.getUTCFullYear() === now.getUTCFullYear() && d.getUTCMonth() === now.getUTCMonth();
}

// Bitrise Hobby: 500 build minutes/month shared. Sum this month's runs.
function collectBitrise() {
  try {
    const body = pyHelper('custom-connectors/custom.bitrise/bin/bitrise.py',
      'code,out=m.call("GET",f"/apps/{m.APP_SLUG}/builds?limit=50");' +
      'print(json.dumps(out.get("data",[])))');
    const month = body.filter((b) => thisMonth(b.triggered_at));
    const minutes = month.reduce((sum, b) => {
      if (!b.started_on_worker_at || !b.finished_at) return sum;
      return sum + Math.max(0, (new Date(b.finished_at) - new Date(b.started_on_worker_at)) / 60000);
    }, 0);
    const latest = body[0] || null;
    return {
      monthMinutes: Math.round(minutes), monthLimit: 500, monthBuilds: month.length,
      latest: latest ? { number: latest.build_number, status: latest.status_text, branch: latest.branch, triggeredAt: latest.triggered_at } : null,
    };
  } catch { return null; }
}

// CircleCI free: 30,000 credits/month; no credits-usage read in the helper,
// so report pipeline count/latest and label credits unknown.
function collectCircleci() {
  try {
    const body = pyHelper('custom-connectors/custom.circleci/bin/circleci.py',
      'code,out=m.request("GET",f"/project/{m.PROJECT}/pipeline");' +
      'print(json.dumps(out.get("items",[])))');
    const month = body.filter((x) => thisMonth(x.created_at));
    const latest = body[0] || null;
    return {
      monthPipelines: month.length, creditLimit: 30000, creditsUsed: null,
      // Estimate only: pipelines x ~3 min x 50 credits/min (macOS medium).
      estimatedCredits: month.length * 3 * 50,
      latest: latest ? { number: latest.number, state: latest.state, createdAt: latest.created_at } : null,
    };
  } catch { return null; }
}

const ZONE_ROLES = {
  'ihor.cc.cd': '后端（专属）',
  'yuzi1225.cc.cd': 'Yu网正式入口',
};
const KNOWN_ZONES = ['ihor.cc.cd', 'yuzi1225.cc.cd', 'ihor.ccwu.cc', 'ihor.us.ci',
  'ihor.xyz.ci', 'yhj.kz.ci', 'yhj.xyz.ci', 'zly.xyz.ci'];

// Real zones/workers via the Cloudflare connector CLI; if it needs approval
// or fails, fall back to the known list and label the source honestly.
function collectCloudflare() {
  try {
    const code = 'async () => { const z=await cloudflare.request({method:"GET",path:"/zones",query:{per_page:50}});'
      + ' const w=await cloudflare.request({method:"GET",path:`/accounts/${accountId}/workers/scripts`});'
      + ' return {zones:z.result.map(x=>({name:x.name,status:x.status})),'
      + 'workers:w.result.map(x=>({id:x.id,modified:x.modified_on}))}; }';
    const out = execFileSync('/opt/hatch/bin/cloudflare',
      ['execute', '--arguments-json', JSON.stringify({ code })],
      { encoding: 'utf8', timeout: 30000 });
    const data = JSON.parse(JSON.parse(out).content[0].text);
    return {
      source: 'cloudflare-api',
      zones: data.zones.map((z) => ({ ...z, role: ZONE_ROLES[z.name] || '备用/未启用' })),
      workers: data.workers,
    };
  } catch {
    return {
      source: 'known-list',
      zones: KNOWN_ZONES.map((name) => ({ name, status: '未知（已知清单）', role: ZONE_ROLES[name] || '备用/未启用' })),
      workers: [{ id: 'bobo-gateway', modified: null }],
    };
  }
}

function collectTelegram() {
  return {
    bot: '@NAVIIHORBOT', channel: '@navi_ihor',
    menuUrl: 'https://yuzi1225.cc.cd/',
    cleanupNote: '机器人自己发的消息 24 小时后自动删；你转发的永不删；频道同样 24 小时清理',
    buttons: '查状态 / 最近收藏 / 帮助',
  };
}

// Scan local cron definition files (filename carries the schedule).
const CRON_NAMES = {
  'altare-daily-checkin-reminder': 'Altare 签到检查（8/12/16/20 点，未签提醒，绝不自动领）',
  'bobo-backend-monitor': '后端巡检 + 快照推送',
  'bobo-backend-daily-backup': '后端每日备份',
  'x-welfare-daily-report': 'X 福利日报（发「福利速报」旁聊）',
  'bobo-ncbl-total-recheck-2026-12-30': 'NCBL 总时长复查（一次性）',
  'taobao-deposit-reminder-2027': '淘宝保证金提取提醒（一次性）',
  'quota-expiry-monitor': '额度/到期巡检',
  'wispbyte-keepalive-reminder': 'Wispbyte 保活提醒（14 天登录）',
  'telegram-bot-message-cleanup': 'Telegram 机器人消息清理兜底',
  'telegram-forward-to-site': 'Telegram 转发同步兜底（主路 webhook 秒存）',
  'fu-wu-qi-guan-li-qi-refresh': '服务器管理器刷新',
  'side-chat-memory-cleanup': '旁聊记忆清理',
  'heartbeat': '心跳',
  'photon-credit-running-out-reminder': 'Photon 赠金用完提醒（一次性）',
};
function collectCrons() {
  const roots = [path.join(WS, 'cron.d')];
  try {
    for (const g of fs.readdirSync(path.join(WS, 'goals'))) roots.push(path.join(WS, 'goals', g, 'crons'));
  } catch {}
  const jobs = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('_')) continue;
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (e.name.endsWith('.md')) {
        const m = e.name.match(/^(.+?)__(.+)\.md$/);
        if (!m) continue;
        const [, id, sched] = m;
        if (sched.startsWith('runonce@') && new Date(sched.slice(8)) < new Date()) continue; // already fired
        jobs.push({ id, name: CRON_NAMES[id] || id, schedule: sched.replace('_user_current', '') });
      }
    }
  };
  roots.forEach(walk);
  jobs.push({ id: 'bobo-build-monitor', name: '四线构建监控（hook，非 cron）', schedule: 'interval@2m' });
  return jobs.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
}

function collectWelfare() {
  const goal = readText('goals/x/GOAL.md');
  const bloggers = goal.match(/(\d+)\s*位固定 X 博主/);
  const ledger = readJSON('goals/x/hidden_files/ledger.json');
  const items = Array.isArray(ledger) ? ledger : [];
  const latest = items.map((i) => i.reportedAt).filter(Boolean).sort().pop() || null;
  return {
    x: {
      bloggers: bloggers ? Number(bloggers[1]) : null,
      reportTime: '每天 08:00 发「福利速报」旁聊',
      scrapeNote: 'Wispbyte 每 3 小时抓取',
      ledgerItems: items.length, latestReportedAt: latest,
    },
    taobao: { at: '2027-03-27T21:52:00+08:00', note: '多渠道提醒提取保证金' },
  };
}

// Newest 3 successful IPAs from the build monitor ledger + local files.
function collectRecentIpas(delivered) {
  if (!delivered?.delivered_by_sha) return [];
  return Object.values(delivered.delivered_by_sha).slice(-3).reverse().map((d) => {
    const file = path.basename(d.ipa || '');
    let size = null, mtime = null;
    try {
      const st = fs.statSync(path.join(WS, d.ipa.replace(/^workspace\//, '')));
      size = st.size; mtime = st.mtime.toISOString();
    } catch {}
    return { file, version: d.version, source: d.source, branch: d.branch, size, mtime };
  }).filter((x) => x.file);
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
  cloudflare: collectCloudflare(),
  telegram: collectTelegram(),
  crons: collectCrons(),
  welfare: collectWelfare(),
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

// Upload the newest 3 IPAs to both hosts so the panel download links work
// whichever host the gateway lands on. Failures are reported, not fatal.
for (const host of [PRIMARY, BACKUP]) {
  for (const x of snapshot.builds.recentIpas || []) {
    try {
      const data = fs.readFileSync(path.join(WS, 'projects/bobo-music/build-monitor/ipa', x.file));
      const r = await fetch(host + '/api/v1/admin/ipa-upload?name=' + encodeURIComponent(x.file), {
        method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: data,
        signal: AbortSignal.timeout(60000),
      });
      console.log('ipa upload', host === PRIMARY ? 'primary' : 'backup', x.file, r.status);
    } catch (e) { console.log('ipa upload failed', host, x.file, String(e.message || e)); }
  }
}

const back = await fetch(PRIMARY + '/api/v1/admin/overview', {
  headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(20000),
});
const overview = await back.json().catch(() => ({}));
const snap = overview.snapshot || {};
console.log('readback: zones', snap.cloudflare?.zones?.length ?? 0, '(' + (snap.cloudflare?.source ?? '?') + ')',
  '| crons', snap.crons?.length ?? 0,
  '| bitrise', snap.builds?.bitrise ? snap.builds.bitrise.monthMinutes + 'min/' + snap.builds.bitrise.monthBuilds : 'unknown',
  '| circleci', snap.builds?.circleci ? snap.builds.circleci.monthPipelines + ' pipelines' : 'unknown',
  '| servers', snap.servers?.length ?? 0,
  '| latest IPA', snap.builds?.latestDelivered?.version ?? 'unknown',
  '| altare bolts', snap.accounts?.altare?.balanceBolts ?? 'unknown',
  '| live probes', (overview.live?.servers || []).map((s) => s.name + '=' + (s.online === null ? 'n/a' : s.online)).join(', '));
