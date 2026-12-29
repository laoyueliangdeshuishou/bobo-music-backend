import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { send } from './util.mjs';

// Photon SMS webhook: US number verification-code monitor (primary role).
export function createPhoton({ root, tgSendOwner, store }) {
const ROOT = root;
// ---- Photon SMS webhook: US number verification-code monitor ----
// Photon pushes message.received events here (Standard Webhooks signed).
// We verify the signature with the destination signing secret stored in
// photon-webhook-secret.txt next to server.mjs (read per request, so
// pasting the secret needs no restart; never logged or returned), then
// forward the SMS to IHOR via the Telegram bot at once. Bot messages are
// recorded for the 24h auto-cleaner like other bot replies.
const PHOTON_QUEUE_FILE = path.join(ROOT, 'photon-sms-queue.json');
function photonSecret() {
  if (process.env.PHOTON_WEBHOOK_SECRET) return process.env.PHOTON_WEBHOOK_SECRET.trim();
  try { return fs.readFileSync(path.join(ROOT, 'photon-webhook-secret.txt'), 'utf8').trim(); } catch { return ''; }
}
function photonVerify(req, rawBody) {
  const secret = photonSecret();
  if (!secret) return false;
  const id = req.headers['webhook-id'] || '';
  const ts = req.headers['webhook-timestamp'] || '';
  const sigHeader = req.headers['webhook-signature'] || '';
  if (!id || !ts || !sigHeader) return false;
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > 300) return false;
  const keyB64 = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  let key;
  try { key = Buffer.from(keyB64, 'base64'); } catch { return false; }
  if (!key.length) return false;
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest();
  for (const part of String(sigHeader).split(/\s+/)) {
    const [version, sig] = part.split(',');
    if (version !== 'v1' || !sig) continue;
    let given;
    try { given = Buffer.from(sig, 'base64'); } catch { continue; }
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return true;
  }
  return false;
}
function photonQueue() {
  if (store) return store.getList('photon-queue', PHOTON_QUEUE_FILE);
  try { const d = JSON.parse(fs.readFileSync(PHOTON_QUEUE_FILE, 'utf8')); return Array.isArray(d) ? d : []; } catch { return []; }
}
function photonQueueSave(items) {
  const kept = items.slice(-200);
  if (store) { store.setList('photon-queue', PHOTON_QUEUE_FILE, kept, (i) => i.eventId); return; }
  const tmp = PHOTON_QUEUE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(kept));
  fs.renameSync(tmp, PHOTON_QUEUE_FILE);
}
function extractCode(text) {
  const s = String(text || '');
  const near = s.match(/(?:code|otp|verification|验证码|驗證碼|校验码|动态码)[^\dA-Za-z]{0,12}(\d{4,8})/i);
  if (near) return near[1];
  const all = [...s.matchAll(/\b(\d{4,8})\b/g)].map(m => m[1]);
  return all.find(c => c.length >= 5 && c.length <= 6) || all[0] || '';
}
async function handlePhotonSms(req, res) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 1048576) return send(res, 413, { error: 'too_large' }); }
  let event;
  try { event = JSON.parse(raw || '{}'); } catch { return send(res, 400, { error: 'bad_json' }); }
  const type = event.type || '';
  // Setup ping: ack even before the secret is pasted, it carries no SMS.
  if (type === 'webhook.ping') return send(res, 200, { ok: true, pong: true });
  if (!photonSecret()) return send(res, 503, { error: 'secret_not_configured' });
  if (!photonVerify(req, raw)) return send(res, 400, { error: 'bad_signature' });
  if (type !== 'message.received') return send(res, 200, { ok: true, ignored: type });
  const obj = event.data?.object || {};
  const text = obj.content?.text || obj.content?.parts?.map(p => p.text || '').join('\n') || '';
  const sender = obj.sentBy?.handle || obj.sentBy?.id || '未知发送方';
  const platform = obj.platform || 'sms';
  const eventId = req.headers['webhook-id'] || event.id || obj.id || '';
  const queue = photonQueue();
  if (eventId && queue.some(i => i.eventId === eventId)) return send(res, 200, { ok: true, duplicate: true });
  const code = extractCode(text);
  const item = {
    eventId, messageId: obj.id || null, platform, sender: String(sender).slice(0, 80),
    text: String(text).slice(0, 2000), code: code || null,
    receivedAt: new Date().toISOString(), notified: false,
  };
  queue.push(item);
  photonQueueSave(queue);
  const lines = ['📱 美国号码收到短信'];
  if (code) lines.push('', `验证码：${code}`);
  lines.push('', `发送方：${sender}`, `原文：${text || '（无文字内容）'}`);
  item.notified = await tgSendOwner(lines.join('\n'));
  photonQueueSave(queue);
  return send(res, 200, { ok: true, notified: item.notified });
}

return { handlePhotonSms, photonQueue, health: () => ({ secretConfigured: !!photonSecret() }) };
}
