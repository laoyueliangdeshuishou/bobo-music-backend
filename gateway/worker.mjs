// BOBO gateway — Cloudflare Worker, the single public entry for the backend.
//
// Routes (zone ihor.cc.cd, dedicated to the backend):
//   ihor.cc.cd/*      -> this worker
//   www.ihor.cc.cd/*  -> this worker (302 to the apex, path preserved)
//
// Routing inside the worker:
//   /api/v1/library/*            -> backup host (InstaBox, lyrics/covers)
//   everything else (/, /admin, /api/v1/*, /health)
//                                -> primary host (Uppcoder, always-on)
// Read-only requests (GET/HEAD outside the library, plus the library
// diff/bundle reads on the backup) fail over to the other host when the
// first choice is unreachable or returns 5xx. Writes (Telegram webhook,
// Photon webhook, admin writes, library sync-list) are NEVER replayed on
// the other host: they return an explicit 502 so the caller can retry.
//
// Upstream addresses come from Worker vars PRIMARY_URL / BACKUP_URL
// (plain_text bindings set at deploy time), never secrets.
// Cover files keep their immutable Cache-Control and are edge-cached.

const COVER_RE = /^\/api\/v1\/library\/covers\/(520|800)\/[0-9a-f]{16}\.jpg$/;
// Paths served by BOTH hosts; only these fail over. Library paths exist
// only on the backup and tg/photon only on the primary — failing those
// over would just return the other host's 404 and mask the real outage,
// so they surface an explicit 502 instead.
const FAILOVER_PATHS = new Set([
  '/', '/health', '/api/v1/health', '/api/v1/metrics', '/api/v1/config',
  '/admin', '/api/v1/admin/overview', '/api/v1/sources', '/api/v1/search',
  '/api/v1/lyrics', '/api/v1/cover',
]);

function isReadOnly(request, pathname) {
  return (request.method === 'GET' || request.method === 'HEAD') && FAILOVER_PATHS.has(pathname);
}

async function proxy(request, upstreamBase, pathname, search, body, timeoutMs) {
  const url = upstreamBase.replace(/\/$/, '') + pathname + search;
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.set('x-forwarded-host', new URL(request.url).host);
  headers.set('x-bobo-gateway', '1');
  const init = { method: request.method, headers, redirect: 'manual' };
  if (body !== undefined) init.body = body;
  if (COVER_RE.test(pathname) && request.method === 'GET') {
    init.cf = { cacheEverything: true, cacheTtl: 31536000 };
  }
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const outHeaders = new Headers(res.headers);
  outHeaders.set('x-bobo-upstream', upstreamBase);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: outHeaders });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const primary = env.PRIMARY_URL;
    const backup = env.BACKUP_URL;
    if (!primary || !backup) {
      return Response.json({ error: 'gateway_not_configured' }, { status: 500 });
    }
    if (url.hostname.startsWith('www.')) {
      const target = new URL(request.url);
      target.hostname = url.hostname.slice(4);
      return Response.redirect(target.toString(), 302);
    }
    const pathname = url.pathname;
    // Root is the human entry point: send browsers straight to the admin.
    // App/API paths are unaffected.
    if (pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
      return Response.redirect(new URL('/admin', url).toString(), 302);
    }
    const isLibrary = pathname.startsWith('/api/v1/library/');
    const first = isLibrary ? backup : primary;
    const second = isLibrary ? primary : backup;
    const readOnly = isReadOnly(request, pathname);
    // Library sync-list uploads can be large; covers stream. Give the
    // backup more time (it may be waking from idle suspend).
    const timeoutMs = isLibrary ? 60000 : 20000;
    const body = (request.method === 'GET' || request.method === 'HEAD')
      ? undefined
      : await request.arrayBuffer();

    let firstError = null;
    try {
      const res = await proxy(request, first, pathname, url.search, body, timeoutMs);
      if (res.status < 500) return res;
      if (!readOnly) return res; // surface the write failure, never replay
      firstError = new Error('upstream_' + res.status);
      // Drain the failed response so the connection can be reused.
      try { await res.arrayBuffer(); } catch {}
    } catch (e) {
      firstError = e;
      if (!readOnly) {
        return Response.json(
          { error: 'upstream_unreachable', detail: 'write not replayed; retry', path: pathname },
          { status: 502 },
        );
      }
    }
    // Read-only failover to the other host (both-host paths only, above).
    try {
      const res = await proxy(request, second, pathname, url.search, body, timeoutMs);
      const headers = new Headers(res.headers);
      headers.set('x-bobo-failover', '1');
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    } catch (e) {
      return Response.json(
        { error: 'both_upstreams_unreachable', path: pathname, detail: String(firstError && firstError.message || firstError) },
        { status: 502 },
      );
    }
  },
};
