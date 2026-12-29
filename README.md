# BOBO-MUSIC Backend

One codebase, two roles, zero dependencies (Node 22). The iOS app is
[bobo-music-ios](https://github.com/laoyueliangdeshuishou/bobo-music-ios);
audio playback goes straight from the app to NetEase and never through
this backend.

| Role | Host | Jobs |
|---|---|---|
| `primary` | Uppcoder (always-on) | App config/announcement, Telegram bot (forward instant-save, 24h auto-cleanup, button menu), Photon SMS verification-code queue |
| `backup` | InstaBox (big persistent disk) | Config fallback, full lyrics + covers library sync for the app |

Role is picked by the `ROLE` env var, else `role.txt` next to `server.mjs`,
else `backup`. `deploy.sh` writes `role.txt` on each host.

## Layout

- `server.mjs` — entry point and router
- `lib/config.mjs` — app config, admin write, legacy iTunes/LRCLIB search/lyrics/cover
- `lib/library.mjs` — lyrics/covers full sync (backup): persistent queue, hash diff, overrides
- `lib/telegram.mjs` + `lib/tg-bot-cleanup.mjs` — Telegram webhook queue and bot replies (primary)
- `lib/photon.mjs` — Photon SMS webhook (primary)
- `lib/probe.mjs` — read-only server metrics for the manager panel
- `lib/admin.mjs` — all-services admin panel + overview/config-sync/lyric-fix/snapshot API (both roles)
- `lib/store.mjs` — SQLite storage (node:sqlite) with JSON mirror + file fallback
- `gateway/worker.mjs` — Cloudflare Worker gateway (single public entry)
- `tests/smoke.mjs` — offline smoke test: `node tests/smoke.mjs`
- `push-snapshot.mjs` — collect local service data and push it to the admin snapshot
- `lib/util.mjs` — shared helpers
- `monitor.mjs` — health/queue monitor with dedupe state (run on a schedule)
- `deploy.sh` — deploy backup (automated) / prepare primary upload bundle
- `backup.sh` — pull config, queues and library index/lyrics to `../backups/<date>/`

## Run locally

```bash
ROLE=primary PORT=8787 node server.mjs
ROLE=backup  PORT=8788 node server.mjs
```

## Secrets (never committed)

Create these files next to `server.mjs` on each host as needed; they are
gitignored and must be supplied by the operator:

- `admin-token.txt` — Bearer token for `POST /api/v1/admin/config` and queue admin reads
- `tg-bot-token.txt` — Telegram bot token (primary; or `TELEGRAM_BOT_TOKEN` env)
- `tg-webhook-secret.txt` — Telegram webhook secret token (primary)
- `tg-owner-chat-id.txt` — owner's numeric Telegram chat id (primary; or `TG_OWNER_CHAT_ID` env)
- `photon-webhook-secret.txt` — Photon webhook signing secret (primary; or `PHOTON_WEBHOOK_SECRET` env)
- `peer-url.txt` — the other host's base URL (or `PEER_URL` env; `backup-url.txt` /
  `primary-url.txt` also accepted). The admin panel uses it for cross-host
  status, config sync and lyric fixes. `deploy.sh` writes it on both hosts.

Runtime data also stays out of git: `config.json` (see `config.example.json`),
`cache/`, `library/`, `tg-queue.json`, `tg-bot-messages.json`,
`photon-sms-queue.json`, `role.txt`, deploy bundles and backups.

## API

Both roles: `GET /`, `GET /health`, `GET /api/v1/health`,
`GET /api/v1/metrics`, `GET /api/v1/config`, `GET /admin` (panel page),
`GET /api/v1/admin/overview` (admin), `POST /api/v1/admin/config` (admin),
`POST /api/v1/admin/config-sync` (admin, also pushes to peer),
`GET|POST /api/v1/admin/lyrics` (admin lyric read/fix, proxied to backup),
`POST /api/v1/admin/snapshot` (admin, all-services snapshot),
`GET /api/v1/sources`,
`GET /api/v1/search?q=`, `GET /api/v1/lyrics?title=&artist=`,
`GET /api/v1/cover?title=&artist=`.

Primary adds: `POST /api/v1/tg-webhook`, `GET /api/v1/tg-queue/count`,
`GET /api/v1/tg-queue` + `POST /api/v1/tg-queue/ack` (admin),
`POST /api/v1/photon-sms`, `GET /api/v1/photon-sms/recent` (admin).

Backup adds: `POST /api/v1/library/sync-list` (≤6000 songs),
`POST /api/v1/library/diff`, `POST /api/v1/library/lyrics/bundle` (≤500),
`GET /api/v1/library/covers/{520,800}/<key>.jpg`,
`GET /api/v1/library/status`.

Library notes: lyrics are fetched by song id from NetEase (no login) with
LRCLIB fallback; covers are downloaded at 520/800px. The fetch queue is
persistent (`library/queue.json`, concurrency 4, backoff, resumable).
Manual fixes in `library/overrides/` win over fetched data. The app syncs
once in full, then only hash-diff changes.

## Admin panel & monitor

Open `/admin` on either host (primary is the main entry), log in with the
admin token (kept only in browser sessionStorage). The panel shows both
hosts' status, edits announcement/feature switches with cross-host sync,
and fixes lyrics by song id (writes `library/overrides/`, wins over fetched).

`monitor.mjs` checks both hosts' health, Telegram queue backlog and library
queue/missing counts. It prints only new problems and recoveries (state file
dedupe), exits 0 when healthy:

```bash
PRIMARY_URL=https://... BACKUP_URL=https://... node monitor.mjs
```

Suggested schedule: every 15 minutes, report output to the owner chat.

## All-services admin panel

`/admin` shows BOBO backend status plus servers, the small site, builds
and account quotas. Live data: public health/metrics probes listed in
the snapshot and the public GitHub API (PRs + Actions). Everything else
comes from an operator snapshot (`admin-snapshot.json`, runtime data,
never committed) pushed from the operator's machine:

```bash
node push-snapshot.mjs            # collect local sources, push, read back
node push-snapshot.mjs --dry-run  # print only
```

Snapshot values are always displayed with their update time; missing
sources show as unknown. The panel never checks in or claims rewards.

## Phase 3: unified domain gateway

`https://ihor.cc.cd` is dedicated to this backend (the small site's public
entry is `https://yuzi1225.cc.cd`, redirecting to its Altare host).
A Cloudflare Worker (`bobo-gateway`, source `gateway/worker.mjs`) is routed
on `ihor.cc.cd/*` and `www.ihor.cc.cd/*` (www 302-redirects to the apex):

- `/api/v1/library/*` → backup host (InstaBox)
- everything else (`/`, `/admin`, `/api/v1/*`, `/health`) → primary (Uppcoder)
- Read-only paths served by both hosts (config, health, metrics, admin
  overview, legacy search/lyrics/cover, `/`, `/admin`) fail over to the
  other host on 5xx/unreachable. Writes (tg/photon webhooks, admin writes,
  library sync-list) are never replayed; they surface an explicit error.
- Cover files keep `Cache-Control: immutable` and are edge-cached.

Upstreams are Worker plain-text vars `PRIMARY_URL` / `BACKUP_URL`.
The old per-host URLs keep working as direct fallbacks.

## Phase 3: SQLite storage

Data lives in `bobo.db` next to `server.mjs` via Node's built-in
`node:sqlite` (zero dependencies): config, admin snapshot, tg queue,
photon queue, bot-message records, library index (songs, cover meta,
lyric metadata, fetch queue). Lyric bodies and cover images stay as files
under `library/`.

- First start imports the existing JSON files; they are kept, not deleted.
- Every write is mirrored back to the legacy JSON file (atomic replace),
  so rollback is simply running the old code, and `backup.sh` keeps
  working (it also copies `bobo.db` and verifies its integrity).
- Editing `config.json` by hand still works: external edits are detected
  (content hash) and re-imported on the next request.
- If a host's Node lacks `node:sqlite`, the store falls back to plain
  JSON files with identical behaviour. `GET /api/v1/health` reports
  `storage: "sqlite" | "file"` and `nodeVersion`.

## Phase 3: server-driven config (app contract)

`GET /api/v1/config` additionally returns the fields below. They are
editable in `/admin` (公告与开关 card) and sync to both hosts via
config-sync. Old app versions ignore unknown fields.

| Field | Type | Default | App behaviour |
|---|---|---|---|
| `theme.accentColor` | string `#RRGGBB` | `#D2FE02` | Primary accent (buttons, highlights, progress). Validate hex before applying; fall back to built-in on invalid. |
| `theme.accentTextColor` | string `#RRGGBB` | `#111111` | Text/icon colour on top of accent surfaces. |
| `texts.homeTitle` | string ≤60 | `BOBO-MUSIC` | Home screen title. Empty = built-in. |
| `texts.recommendTitle` | string ≤60 | `为你推荐` | Recommendation section heading. |
| `texts.emptyStateTitle` | string ≤60 | `暂无内容` | Empty-state heading (no results / empty list). |
| `texts.emptyStateSubtitle` | string ≤200 | `` | Empty-state subheading; hide when empty. |
| `homeSections` | array ≤10 of `{id,title,subtitle,type,enabled}` | `[]` | Home layout sections in order; `type` ∈ `recommend/recent/liked/daily/custom`. `[]` = built-in layout. Skip `enabled:false`; unknown `type` = `custom` (title only / hide content the app cannot fill). |
| `maintenance.enabled` | bool | `false` | When true, show a blocking maintenance notice on launch (still allow dismissing to local/offline playback if possible). |
| `maintenance.title` | string ≤60 | `维护中` | Maintenance notice title. |
| `maintenance.message` | string ≤500 | `` | Maintenance notice body. |

App networking contract:

- Primary base URL: `https://ihor.cc.cd` (all `/api/v1/*` paths unchanged,
  including library sync and cover files).
- Fallbacks, in order, when the gateway is unreachable: the previous
  primary host URL, then the previous backup host URL (config/health from
  either; library only from backup).
- Cache the last good config locally and apply it on launch before the
  network returns, so theme/texts/maintenance do not flash.
