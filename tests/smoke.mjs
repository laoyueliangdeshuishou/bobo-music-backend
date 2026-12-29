// Phase-3 smoke test: SQLite migration, config expansion, gateway routing.
// Offline: spawns both roles in temp dirs seeded with legacy JSON files.
// Run: node tests/smoke.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bobo-smoke-'));
const primaryDir = path.join(tmp, 'primary');
const backupDir = path.join(tmp, 'backup');
for (const d of [primaryDir, backupDir]) {
  fs.mkdirSync(path.join(d, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'server.mjs'), path.join(d, 'server.mjs'));
  for (const f of fs.readdirSync(path.join(ROOT, 'lib'))) {
    fs.copyFileSync(path.join(ROOT, 'lib', f), path.join(d, 'lib', f));
  }
  fs.writeFileSync(path.join(d, 'admin-token.txt'), 'smoke-token');
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({
    announcement: 'legacy announcement', minAppVersion: '1.2.3',
    features: { borderBeamTrial: false },
  }));
}
// Legacy primary data: tg queue, photon queue, bot messages.
fs.writeFileSync(path.join(primaryDir, 'tg-queue.json'), JSON.stringify([
  { update_id: 111, status: 'pending', text: 'seeded', links: [] },
]));
fs.writeFileSync(path.join(primaryDir, 'photon-sms-queue.json'), JSON.stringify([
  { eventId: 'evt-1', text: 'code 123456', code: '123456', receivedAt: '2026-01-01T00:00:00Z' },
]));
fs.writeFileSync(path.join(primaryDir, 'tg-bot-messages.json'), JSON.stringify([
  { chat_id: 1, message_id: 2, sent_at: Date.now() },
]));
fs.writeFileSync(path.join(primaryDir, 'tg-owner-chat-id.txt'), '424242');
fs.writeFileSync(path.join(primaryDir, 'tg-webhook-secret.txt'), 'smoke-secret');
// Legacy backup data: library index + one lyric + one cover.
const libDir = path.join(backupDir, 'library');
fs.mkdirSync(path.join(libDir, 'lyrics'), { recursive: true });
fs.mkdirSync(path.join(libDir, 'covers', '520'), { recursive: true });
fs.mkdirSync(path.join(libDir, 'covers', '800'), { recursive: true });
const coverKey = '0123456789abcdef';
fs.writeFileSync(path.join(libDir, 'songs.json'), JSON.stringify({
  updatedAt: '2026-01-01T00:00:00Z',
  songs: { 999: { id: 999, name: 'Seed', artist: 'A', album: 'B', albumId: 1, coverUrl: 'https://p1.music.126.net/x.jpg', coverKey, durationSec: 200 } },
}));
fs.writeFileSync(path.join(libDir, 'queue.json'), JSON.stringify({ jobs: [] }));
fs.writeFileSync(path.join(libDir, 'covers', 'meta.json'), JSON.stringify({
  [coverKey]: { coverUrl: 'https://p1.music.126.net/x.jpg', hash520: 'hash520', size520: 4, updatedAt: '2026-01-01T00:00:00Z' },
}));
fs.writeFileSync(path.join(libDir, 'lyrics', '999.json'), JSON.stringify({
  id: 999, synced: '[00:01.00]hello', plain: 'hello', source: 'netease', hash: 'lyrichash', updatedAt: '2026-01-01T00:00:00Z',
}));
fs.writeFileSync(path.join(libDir, 'covers', '520', coverKey + '.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
fs.writeFileSync(path.join(backupDir, 'admin-snapshot.json'), JSON.stringify({ servers: [], updatedAt: '2026-01-01T00:00:00Z' }));

const procs = [];
function start(dir, role, port, peerPort) {
  fs.writeFileSync(path.join(dir, 'peer-url.txt'), `http://127.0.0.1:${peerPort}`);
  const proc = spawn('node', ['server.mjs'], {
    cwd: dir,
    env: { ...process.env, ROLE: role, PORT: String(port), TG_BOT_TOKEN: '', TELEGRAM_BOT_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => process.stderr.write(`[${role}] ${d}`));
  procs.push(proc);
  return proc;
}
async function waitHealth(port) {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/v1/health`); if (r.ok) return r.json(); } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start on ' + port);
}
const auth = { Authorization: 'Bearer smoke-token', 'Content-Type': 'application/json' };

try {
  start(primaryDir, 'primary', 18787, 18788);
  start(backupDir, 'backup', 18788, 18787);
  const hp = await waitHealth(18787);
  const hb = await waitHealth(18788);
  console.log('health primary', hp.role, hp.storage, hp.nodeVersion);
  console.log('health backup', hb.role, hb.storage, hb.nodeVersion);
  assert.equal(hp.storage, 'sqlite');
  assert.equal(hb.storage, 'sqlite');
  assert.ok(fs.existsSync(path.join(primaryDir, 'bobo.db')), 'primary bobo.db created');
  assert.ok(fs.existsSync(path.join(backupDir, 'bobo.db')), 'backup bobo.db created');
  // Legacy files retained.
  assert.ok(fs.existsSync(path.join(primaryDir, 'tg-queue.json')));

  // Config: legacy values + new defaults.
  let cfg = await (await fetch('http://127.0.0.1:18787/api/v1/config')).json();
  assert.equal(cfg.announcement, 'legacy announcement');
  assert.equal(cfg.features.borderBeamTrial, false);
  assert.equal(cfg.theme.accentColor, '#D2FE02');
  assert.equal(cfg.maintenance.enabled, false);
  assert.deepEqual(cfg.homeSections, []);

  // Config patch: new fields + validation (bad color rejected silently).
  let r = await fetch('http://127.0.0.1:18787/api/v1/admin/config', {
    method: 'POST', headers: auth,
    body: JSON.stringify({
      theme: { accentColor: '#ff8800', accentTextColor: 'not-a-color' },
      texts: { homeTitle: '新标题', recommendTitle: '推荐' },
      homeSections: [{ title: '为你推荐', subtitle: 's', type: 'recommend' }, { title: '', type: 'x' }, { title: '最近', type: 'bogus' }],
      maintenance: { enabled: true, title: '维护', message: '稍等' },
    }),
  });
  assert.equal(r.status, 200);
  cfg = await (await fetch('http://127.0.0.1:18787/api/v1/config')).json();
  assert.equal(cfg.theme.accentColor, '#FF8800');
  assert.equal(cfg.theme.accentTextColor, '#111111'); // invalid ignored
  assert.equal(cfg.texts.homeTitle, '新标题');
  assert.equal(cfg.homeSections.length, 2);
  assert.equal(cfg.homeSections[1].type, 'custom'); // bogus type sanitized
  assert.equal(cfg.maintenance.enabled, true);
  // Mirrored to config.json for rollback.
  const mirrored = JSON.parse(fs.readFileSync(path.join(primaryDir, 'config.json'), 'utf8'));
  assert.equal(mirrored.theme.accentColor, '#FF8800');

  // External config.json edit is re-imported.
  mirrored.announcement = 'edited externally';
  fs.writeFileSync(path.join(primaryDir, 'config.json'), JSON.stringify(mirrored));
  cfg = await (await fetch('http://127.0.0.1:18787/api/v1/config')).json();
  assert.equal(cfg.announcement, 'edited externally');

  // TG queue: seeded item visible, ack works, mirror updated.
  let q = await (await fetch('http://127.0.0.1:18787/api/v1/tg-queue', { headers: auth })).json();
  assert.equal(q.items.length, 1);
  assert.equal(q.items[0].update_id, 111);
  r = await fetch('http://127.0.0.1:18787/api/v1/tg-queue/ack', {
    method: 'POST', headers: auth, body: JSON.stringify({ update_ids: [111] }),
  });
  assert.equal((await r.json()).pending, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(primaryDir, 'tg-queue.json'), 'utf8'))[0].status, 'synced');

  // Photon recent from migrated queue.
  const recent = await (await fetch('http://127.0.0.1:18787/api/v1/photon-sms/recent', { headers: auth })).json();
  assert.equal(recent.items[0].eventId, 'evt-1');

  // Library: status/diff/bundle/cover from migrated index.
  const status = await (await fetch('http://127.0.0.1:18788/api/v1/library/status')).json();
  assert.equal(status.total, 1);
  assert.equal(status.ready.lyrics, 1);
  assert.equal(status.ready.covers520, 1);
  const diff = await (await fetch('http://127.0.0.1:18788/api/v1/library/diff', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lyrics: {}, covers520: {} }),
  })).json();
  assert.deepEqual(diff.lyrics, [999]);
  assert.equal(diff.covers520[0].coverKey, coverKey);
  const bundle = await (await fetch('http://127.0.0.1:18788/api/v1/library/lyrics/bundle', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [999] }),
  })).json();
  assert.equal(bundle.lyrics[999].plain, 'hello');
  const cover = await fetch(`http://127.0.0.1:18788/api/v1/library/covers/520/${coverKey}.jpg`);
  assert.equal(cover.status, 200);
  assert.match(cover.headers.get('cache-control'), /immutable/);

  // Admin overview: storage + snapshot migrated.
  const ov = await (await fetch('http://127.0.0.1:18788/api/v1/admin/overview?local=1', { headers: auth })).json();
  assert.equal(ov.storage.mode, 'sqlite');
  assert.ok(ov.snapshot);
  const page = await (await fetch('http://127.0.0.1:18787/admin')).text();
  assert.match(page, /输入你的登录密钥/);
  assert.doesNotMatch(page, /设置你的登录密钥/);
  assert.match(page, /修改登录密钥/);
  assert.match(page, /accentColor/);
  assert.match(page, /主题色/);
  assert.doesNotMatch(page, /公告与开关|歌词修正|homeSections|maintenanceEnabled/);
  // 左右翻页 + 精简全中文：每区块一页，旧锚点导航和英文状态/说明文字不再出现。
  assert.match(page, /id="pager"/);
  assert.match(page, /id="topNav"/);
  assert.equal((page.match(/class="page"/g) || []).length, 11);
  // v2 页序：总览/后端/福利提醒/定时任务/构建/Yu网/服务器/域名/Telegram/账号额度/密钥
  const titles = [...page.matchAll(/data-title="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(titles, ['总览', '后端', '福利提醒', '定时任务', '构建', 'Yu网', '服务器', '域名', 'Telegram', '账号额度', '密钥']);
  assert.doesNotMatch(page, /🎵|BOBO 后端|小网站|data-title="公告"|sec-cloudflare|最近构建成功的三个文件| credits|bolts |active<\/span>|快照自动扫描|来源：|Worker /);
  // 公告并入后端页：公告表单在后端页内、独立公告页不存在。
  const backendPage = page.slice(page.indexOf('data-title="后端"'), page.indexOf('data-title="福利提醒"'));
  for (const sec of ['id="annEnabled"', 'id="annTitle"', 'id="accentColor"', 'id="saveConfigBtn"', 'id="annStack"']) {
    assert.ok(backendPage.includes(sec), 'announcement in backend page: ' + sec);
  }
  for (const sec of ['Bitrise', 'CircleCI', 'Codemagic', '估算', '备用机连接']) {
    assert.match(page, new RegExp(sec), 'admin page has ' + sec);
  }
  // IPA upload/download roundtrip + auth.
  r = await fetch('http://127.0.0.1:18787/api/v1/admin/ipa-upload?name=BOBO_MUSIC-9.9.9-test.ipa',
    { method: 'POST', headers: auth, body: Buffer.from('fake-ipa-bytes') });
  assert.equal(r.status, 200);
  const dl = await fetch('http://127.0.0.1:18787/api/v1/admin/ipa/BOBO_MUSIC-9.9.9-test.ipa?token=smoke-token');
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), 'fake-ipa-bytes');
  assert.equal((await fetch('http://127.0.0.1:18787/api/v1/admin/ipa/BOBO_MUSIC-9.9.9-test.ipa')).status, 401);
  // Page script must parse (a literal newline in a string once killed it).
  for (const m of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(m[1]);

  // Owner-set login password: setup code -> set -> both hosts accept it,
  // internal token keeps working, change-password rotates it everywhere.
  const post = (port, path, headers, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body || {}),
  });
  const overviewStatus = async (port, pw) => (await fetch(
    `http://127.0.0.1:${port}/api/v1/admin/overview?local=1`,
    { headers: { Authorization: 'Bearer ' + pw } })).status;
  r = await post(18787, '/api/v1/admin/setup-code', {}, {});
  assert.equal(r.status, 401); // no credential
  r = await post(18787, '/api/v1/admin/setup-code', { Authorization: 'Bearer wrong' }, {});
  assert.equal(r.status, 401); // wrong credential
  r = await post(18787, '/api/v1/admin/setup-code', auth, {});
  assert.equal(r.status, 200);
  const { setupCode } = await r.json();
  assert.ok(setupCode && setupCode.length >= 22);
  r = await post(18787, '/api/v1/admin/set-password', {}, { setupCode: 'nope', newPassword: 'user-pass-1' });
  assert.equal(r.status, 401); // wrong code
  assert.equal((await r.json()).error, 'bad_setup_code');
  r = await post(18787, '/api/v1/admin/set-password', {}, { setupCode, newPassword: 'short' });
  assert.equal(r.status, 400); // too short, code not burned
  r = await post(18787, '/api/v1/admin/set-password', {}, { setupCode, newPassword: 'user-pass-1' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).peer.ok, true); // hash synced to backup
  assert.equal(await overviewStatus(18787, 'user-pass-1'), 200); // user pw on primary
  assert.equal(await overviewStatus(18788, 'user-pass-1'), 200); // user pw on backup (peer sync)
  assert.equal(await overviewStatus(18787, 'smoke-token'), 200); // internal token still works
  assert.equal(await overviewStatus(18787, 'user-pass-x'), 401);
  r = await post(18787, '/api/v1/admin/set-password', {}, { setupCode, newPassword: 'user-pass-9' });
  assert.equal(r.status, 410); // setup code is one-time
  r = await post(18788, '/api/v1/admin/sync-user-password',
    { Authorization: 'Bearer user-pass-1' }, { salt: 'a'.repeat(32), hash: 'b'.repeat(128) });
  assert.equal(r.status, 401); // sync endpoint is internal-token only
  r = await post(18787, '/api/v1/admin/change-password',
    { Authorization: 'Bearer user-pass-1' }, { newPassword: 'user-pass-2' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).peer.ok, true);
  assert.equal(await overviewStatus(18787, 'user-pass-1'), 401); // old pw dead
  assert.equal(await overviewStatus(18787, 'user-pass-2'), 200);
  assert.equal(await overviewStatus(18788, 'user-pass-2'), 200); // rotated on backup too
  assert.ok(fs.existsSync(path.join(primaryDir, 'admin-user.json')));
  assert.ok(!fs.existsSync(path.join(primaryDir, 'admin-setup.json')));

  // Restart persistence: kill primary, restart, config + queue survive.
  procs[0].kill();
  await new Promise((r2) => setTimeout(r2, 500));
  start(primaryDir, 'primary', 18787, 18788);
  await waitHealth(18787);
  cfg = await (await fetch('http://127.0.0.1:18787/api/v1/config')).json();
  assert.equal(cfg.theme.accentColor, '#FF8800');
  q = await (await fetch('http://127.0.0.1:18787/api/v1/tg-queue/count')).json();
  assert.equal(q.pending, 0);

  // Gateway routing/failover with mocked fetch.
  const gateway = (await import(path.join(ROOT, 'gateway', 'worker.mjs'))).default;
  const env = { PRIMARY_URL: 'https://primary.example', BACKUP_URL: 'https://backup.example' };
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).startsWith('https://primary.example')) return new Response('primary down', { status: 503 });
    return Response.json({ ok: true, from: 'backup' });
  };
  try {
    // Read-only config fails over primary -> backup.
    let res = await gateway.fetch(new Request('https://ihor.cc.cd/api/v1/config'), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-bobo-failover'), '1');
    // Library goes straight to backup.
    calls.length = 0;
    res = await gateway.fetch(new Request('https://ihor.cc.cd/api/v1/library/status'), env);
    assert.equal(res.status, 200);
    assert.ok(calls[0].startsWith('https://backup.example'));
    // Write is never replayed: primary 503 surfaces, backup not called.
    calls.length = 0;
    res = await gateway.fetch(new Request('https://ihor.cc.cd/api/v1/tg-webhook', { method: 'POST', body: '{}' }), env);
    assert.equal(res.status, 503);
    assert.equal(calls.length, 1);
    // www redirects to apex.
    res = await gateway.fetch(new Request('https://www.ihor.cc.cd/admin?x=1'), env);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://ihor.cc.cd/admin?x=1');
  } finally { globalThis.fetch = realFetch; }

  console.log('SMOKE OK');
} finally {
  for (const p of procs) { try { p.kill(); } catch {} }
  fs.rmSync(tmp, { recursive: true, force: true });
}
