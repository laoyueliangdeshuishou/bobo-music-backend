// Telegram bot message auto-cleanup (drop-in, zero dependencies, Node >= 18)
// Rule (佬): only delete messages the bot itself sent, keep them 24h, then delete.
// User-sent/forwarded messages are never touched: cleanup only iterates ids
// recorded here at send time.
import fs from 'node:fs';
import path from 'node:path';

const HOUR = 3600 * 1000;

export function createBotMessageCleaner({
  token,                                   // existing backend bot token config; never logged
  storeFile,                               // persistent JSON file, e.g. path.join(ROOT, 'tg-bot-messages.json')
  store = null,                            // optional SQLite store (lib/store.mjs); file stays as mirror
  retentionMs = Number(process.env.TG_BOT_MSG_RETENTION_MS) || 24 * HOUR, // env override only for shortened tests
  maxAgeMs = 48 * HOUR,                    // Bot API cannot delete messages older than 48h
  fetchImpl = fetch,
  apiBase = process.env.TG_API_BASE || 'https://api.telegram.org',
  log = () => {},
} = {}) {
  if (!token) throw new Error('tg-cleanup: token required');
  if (!storeFile) throw new Error('tg-cleanup: storeFile required');

  function load() {
    const d = store ? store.getList('tg-bot-messages', storeFile) : (() => {
      try { return JSON.parse(fs.readFileSync(storeFile, 'utf8')); } catch { return []; }
    })();
    return Array.isArray(d) ? d.filter(r => r && r.chat_id != null && r.message_id != null && r.sent_at) : [];
  }
  function save(records) {
    if (store) { store.setList('tg-bot-messages', storeFile, records, r => r.chat_id + ':' + r.message_id); return; }
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    const tmp = storeFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(records));
    fs.renameSync(tmp, storeFile); // atomic replace
  }

  // Record a message this backend just sent. Call with the sendMessage result.
  function record(chatId, messageId, sentAtMs = Date.now()) {
    if (chatId == null || messageId == null) return false;
    const records = load();
    if (records.some(r => String(r.chat_id) === String(chatId) && r.message_id === messageId)) return true;
    records.push({ chat_id: chatId, message_id: messageId, sent_at: sentAtMs });
    save(records.slice(-5000));
    return true;
  }
  function recordSent(apiResult, sentAtMs = Date.now()) {
    const m = apiResult && apiResult.result ? apiResult.result : apiResult;
    if (!m || !m.chat || m.message_id == null) return false;
    return record(m.chat.id, m.message_id, sentAtMs);
  }

  async function cleanupOnce(nowMs = Date.now()) {
    const records = load();
    const keep = [];
    let deleted = 0, dropped = 0, failed = 0;
    for (const r of records) {
      const age = nowMs - r.sent_at;
      if (age < retentionMs) { keep.push(r); continue; }
      if (age > maxAgeMs) { dropped++; continue; } // too old for Bot API: drop record only
      try {
        const res = await fetchImpl(`${apiBase}/bot${token}/deleteMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: r.chat_id, message_id: r.message_id }),
        });
        const body = await res.json().catch(() => ({}));
        if (body && body.ok) { deleted++; continue; }
        const desc = String((body && body.description) || '');
        // Already manually deleted / not found / cannot be deleted: drop, don't retry forever.
        if (/not found|can't be deleted|cannot be deleted|message identifier is not specified/i.test(desc)) { dropped++; continue; }
        failed++; keep.push(r); // transient error: retry next round, still bounded by 48h drop
      } catch { failed++; keep.push(r); }
    }
    if (deleted || dropped) save(keep);
    log(`tg-cleanup: deleted=${deleted} dropped=${dropped} failed=${failed} kept=${keep.length}`);
    return { deleted, dropped, failed, kept: keep.length };
  }

  let timer = null;
  function start(intervalMs = HOUR) {
    if (timer) return timer;
    cleanupOnce().catch(() => {}); // catch up on boot (covers restarts)
    timer = setInterval(() => cleanupOnce().catch(() => {}), intervalMs);
    if (timer.unref) timer.unref();
    return timer;
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { record, recordSent, cleanupOnce, start, stop, _load: load };
}
