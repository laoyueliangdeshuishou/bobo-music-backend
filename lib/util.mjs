import crypto from 'node:crypto';

export function send(res, code, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization' });
  res.end(body);
}

// Rate limit: 120 req/min/IP (library cover files are exempt in the router).
const hits = new Map();
export function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 120;
}

export async function fetchJSON(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'BOBO-MUSIC-prototype/0.1' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('upstream ' + r.status);
  return r.json();
}

export async function readBodyJSON(req, limitBytes) {
  const chunks = []; let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) { const e = new Error('too_large'); e.code = 413; throw e; }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { const e = new Error('bad_json'); e.code = 400; throw e; }
}

export function timingSafeEqualStr(given, expected) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(String(expected || ''));
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}
