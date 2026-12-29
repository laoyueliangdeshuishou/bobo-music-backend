import fs from 'node:fs';
import path from 'node:path';
import { send, timingSafeEqualStr } from './util.mjs';
import { createBotMessageCleaner } from './tg-bot-cleanup.mjs';

// Telegram webhook instant-save queue + bot replies/auto-cleanup (primary role).
export function createTelegram({ root, isAdmin, store }) {
const ROOT = root;
// ---- Telegram webhook instant-save queue ----
// Telegram pushes updates here; items are queued locally at once and the
// reply confirms receipt in seconds. Muse syncs the queue into the small
// site's Telegram section (Altare) and acks via the admin endpoints;
// document download happens on the Muse side during sync.
//
// Bot replies + auto-cleanup (IHOR's rule, 2026-12-29): only bot-sent
// messages are deleted, after 24h; IHOR's forwarded messages never are.
// That needs the message_id of each bot reply, so when TELEGRAM_BOT_TOKEN
// is set in the environment, replies go through the Bot API and are
// recorded for the hourly cleaner. Without the token we fall back to the
// webhook response method (instant reply, but no message_id to clean up).
// The token itself is never logged or returned by any endpoint.
const TG_QUEUE_FILE = path.join(ROOT, 'tg-queue.json');
function tgOwnerChatId() {
  if (process.env.TG_OWNER_CHAT_ID) return Number(process.env.TG_OWNER_CHAT_ID) || 0;
  try { return Number(fs.readFileSync(path.join(ROOT, 'tg-owner-chat-id.txt'), 'utf8').trim()) || 0; } catch { return 0; }
}
const TG_OWNER_CHAT_ID = tgOwnerChatId();
// Token source: env var if the host supports it, else tg-bot-token.txt next
// to server.mjs (same pattern as admin-token.txt / tg-webhook-secret.txt;
// Uppcoder has no custom env-var UI). Read once at startup.
function tgBotToken() {
  if (process.env.TELEGRAM_BOT_TOKEN || process.env.TG_BOT_TOKEN) {
    return process.env.TELEGRAM_BOT_TOKEN || process.env.TG_BOT_TOKEN;
  }
  try { return fs.readFileSync(path.join(ROOT, 'tg-bot-token.txt'), 'utf8').trim(); } catch { return ''; }
}
const TG_BOT_TOKEN = tgBotToken();
const TG_API_BASE = process.env.TG_API_BASE || 'https://api.telegram.org';
const TG_KEYBOARD = {
  keyboard: [[{ text: '查状态' }, { text: '最近收藏' }], [{ text: '帮助' }]],
  resize_keyboard: true,
  is_persistent: true,
};
// Small-site entry (menu button web_app). The site itself lives on Altare;
// yuzi1225.cc.cd is its public entry domain (redirects there).
const SITE_URL = process.env.SITE_URL || 'https://yuzi1225.cc.cd';
let tgCleaner = null;
if (TG_BOT_TOKEN) {
  tgCleaner = createBotMessageCleaner({
    token: TG_BOT_TOKEN,
    storeFile: path.join(ROOT, 'tg-bot-messages.json'),
    store,
    log: m => console.log(m),
  });
  tgCleaner.start();
  // Keep the owner's chat menu button pointing at the small site (idempotent;
  // menu buttons are per-chat, the default stays the commands menu).
  fetch(`${TG_API_BASE}/bot${TG_BOT_TOKEN}/setChatMenuButton`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TG_OWNER_CHAT_ID, menu_button: { type: 'web_app', text: '小网站', web_app: { url: SITE_URL } } }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => {});
}
async function tgReply(res, chatId, text) {
  if (TG_BOT_TOKEN) {
    try {
      const r = await fetch(`${TG_API_BASE}/bot${TG_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, reply_markup: TG_KEYBOARD }),
        signal: AbortSignal.timeout(10000),
      });
      const body = await r.json().catch(() => ({}));
      if (body && body.ok) {
        if (tgCleaner) tgCleaner.recordSent(body);
        return send(res, 200, { ok: true });
      }
    } catch {}
    // API send failed: fall through to the webhook reply so IHOR still
    // gets an instant confirmation (that copy just won't auto-clean).
  }
  return send(res, 200, { method: 'sendMessage', chat_id: chatId, text, reply_markup: TG_KEYBOARD });
}
function tgHelpText() {
  return [
    '这是 IHOR 的私人机器人。',
    '',
    '• 转发链接、文档或文字给我，自动存入小网站 Telegram 板块',
    '• 点底部按钮：查状态 / 最近收藏 / 帮助',
    '• 机器人发的消息 24 小时后自动删除，你转发的消息不会删',
    '• 构建、签到和重要提醒也会通过我通知你',
  ].join('\n');
}
function tgStatusText() {
  const queue = tgQueue();
  const pending = queue.filter(i => i.status === 'pending').length;
  const synced = queue.filter(i => i.status === 'synced');
  const last = queue[queue.length - 1];
  return [
    '机器人状态：正常',
    `待同步收藏：${pending} 条`,
    `已同步收藏（近期记录）：${synced.length} 条`,
    last ? `最近收到：${String(last.receivedAt || '').replace('T', ' ').slice(0, 16)}` : '最近收到：暂无',
    `自动清理：${TG_BOT_TOKEN ? '已开启，机器人消息留 24 小时' : '未开启（后端还没配置机器人钥匙）'}`,
    `后端已运行：${Math.round(process.uptime() / 60)} 分钟`,
  ].join('\n');
}
function tgFavoritesText() {
  const items = tgQueue().slice(-5).reverse();
  if (!items.length) return '最近还没有收藏。转发链接、文档或文字给我，就会存进小网站 Telegram 板块。';
  const lines = items.map((i, n) => {
    const title = (String(i.text || '').split('\n')[0] || i.file?.file_name || i.links?.[0] || '（媒体）').slice(0, 50);
    const link = i.links?.[0] ? `\n${i.links[0]}` : '';
    return `${n + 1}. ${title}${link}`;
  });
  return '最近收藏：\n' + lines.join('\n');
}
function tgSecret() {
  try { return fs.readFileSync(path.join(ROOT, 'tg-webhook-secret.txt'), 'utf8').trim(); } catch { return ''; }
}
function tgQueue() {
  if (store) return store.getList('tg-queue', TG_QUEUE_FILE);
  try { const d = JSON.parse(fs.readFileSync(TG_QUEUE_FILE, 'utf8')); return Array.isArray(d) ? d : []; } catch { return []; }
}
function tgQueueSave(items) {
  const kept = items.slice(-500);
  if (store) { store.setList('tg-queue', TG_QUEUE_FILE, kept, (i) => i.update_id); return; }
  const tmp = TG_QUEUE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(kept));
  fs.renameSync(tmp, TG_QUEUE_FILE);
}
function tgLinks(msg) {
  const text = msg.text || msg.caption || '';
  const links = [];
  for (const ent of [...(msg.entities || []), ...(msg.caption_entities || [])]) {
    if (ent.type === 'text_link' && ent.url) links.push(ent.url);
    else if (ent.type === 'url') {
      const buf = Buffer.from(text, 'utf16le');
      links.push(buf.subarray(ent.offset * 2, (ent.offset + ent.length) * 2).toString('utf16le'));
    }
  }
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/g)) links.push(m[0]);
  const origin = msg.forward_origin || {};
  if (origin.chat?.username && origin.message_id) links.push(`https://t.me/${origin.chat.username}/${origin.message_id}`);
  return [...new Set(links)];
}
async function handleTgWebhook(req, res) {
  if (!timingSafeEqualStr(req.headers['x-telegram-bot-api-secret-token'] || '', tgSecret())) return send(res, 403, { error: 'unauthorized' });
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 1048576) return send(res, 413, { error: 'too_large' }); }
  let update;
  try { update = JSON.parse(body || '{}'); } catch { return send(res, 400, { error: 'bad_json' }); }
  const msg = update.message || update.edited_message || {};
  const chatId = msg.chat?.id;
  if (chatId !== TG_OWNER_CHAT_ID || msg.from?.id !== TG_OWNER_CHAT_ID) return send(res, 200, { ok: true, ignored: true });
  // Bottom-button / command handling: only for messages IHOR typed himself,
  // never for forwards (a forwarded "帮助" is a收藏, not a command).
  if (update.message && !msg.forward_origin && typeof msg.text === 'string') {
    const cmd = msg.text.trim().replace(/@\w+$/, '');
    if (cmd === '/start' || cmd === '/help' || cmd === '帮助') return tgReply(res, chatId, tgHelpText());
    if (cmd === '/status' || cmd === '查状态') return tgReply(res, chatId, tgStatusText());
    if (cmd === '/favorites' || cmd === '最近收藏') return tgReply(res, chatId, tgFavoritesText());
  }
  const queue = tgQueue();
  if (queue.some(i => i.update_id === update.update_id)) {
    return tgReply(res, chatId, '这条已经收过了，不重复存。');
  }
  const text = msg.text || msg.caption || '';
  const mediaKind = ['photo', 'video', 'document', 'audio', 'voice', 'animation'].find(k => msg[k]) || null;
  let file = null;
  if (mediaKind === 'photo') {
    const biggest = [...msg.photo].sort((x, y) => (y.file_size || 0) - (x.file_size || 0))[0];
    file = { file_id: biggest.file_id, file_name: 'photo.jpg', file_size: biggest.file_size || null, mime_type: 'image/jpeg' };
  } else if (mediaKind) {
    const o = msg[mediaKind];
    file = { file_id: o.file_id, file_name: o.file_name || null, file_size: o.file_size || null, mime_type: o.mime_type || null };
  }
  const origin = msg.forward_origin || {};
  const source = origin.chat?.title || origin.chat?.username || origin.sender_user?.first_name || origin.sender_user_name || '';
  const item = {
    update_id: update.update_id, message_id: msg.message_id, date: msg.date || null,
    receivedAt: new Date().toISOString(), status: 'pending',
    text: text || null, links: tgLinks(msg), media: mediaKind, file,
    source: String(source).slice(0, 80),
  };
  queue.push(item);
  tgQueueSave(queue);
  const kindLabel = file ? '文档/媒体' : (item.links.length ? '链接' : '文字');
  const title = (text.split('\n')[0] || file?.file_name || item.links[0] || '').slice(0, 60);
  return tgReply(res, chatId,
    `已秒存到队列（${kindLabel}）${title ? '：' + title : ''}\n正在同步进小网站 Telegram 板块，同步完不再重复打扰；失败会另行告诉你。`);
}
async function handleTgQueueAdmin(req, res, p) {
  if (!isAdmin(req)) return send(res, 401, { error: 'unauthorized' });
  if (p === '/api/v1/tg-queue' && req.method === 'GET') {
    return send(res, 200, { ok: true, items: tgQueue().filter(i => i.status === 'pending') });
  }
  if (p === '/api/v1/tg-queue/ack' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 65536) return send(res, 413, { error: 'too_large' }); }
    let patch;
    try { patch = JSON.parse(body || '{}'); } catch { return send(res, 400, { error: 'bad_json' }); }
    const ids = new Set(Array.isArray(patch.update_ids) ? patch.update_ids : []);
    const queue = tgQueue().map(i => ids.has(i.update_id) ? { ...i, status: 'synced', syncedAt: new Date().toISOString() } : i);
    tgQueueSave(queue);
    return send(res, 200, { ok: true, pending: queue.filter(i => i.status === 'pending').length });
  }
  return send(res, 404, { error: 'not_found', path: p });
}

async function tgSendOwner(text) {
  if (!TG_BOT_TOKEN || !TG_OWNER_CHAT_ID) return false;
  try {
    const r = await fetch(`${TG_API_BASE}/bot${TG_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_OWNER_CHAT_ID, text }),
      signal: AbortSignal.timeout(10000),
    });
    const body = await r.json().catch(() => ({}));
    if (body && body.ok) { if (tgCleaner) tgCleaner.recordSent(body); return true; }
  } catch {}
  return false;
}
return {
  handleTgWebhook, handleTgQueueAdmin, tgSendOwner,
  tgQueuePending: () => tgQueue().filter(i => i.status === 'pending').length,
  health: () => ({ tokenConfigured: !!TG_BOT_TOKEN, cleanupEnabled: !!tgCleaner, buttons: true }),
};
}
