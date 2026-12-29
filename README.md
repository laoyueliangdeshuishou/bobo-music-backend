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
- `lib/util.mjs` — shared helpers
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

Runtime data also stays out of git: `config.json` (see `config.example.json`),
`cache/`, `library/`, `tg-queue.json`, `tg-bot-messages.json`,
`photon-sms-queue.json`, `role.txt`, deploy bundles and backups.

## API

Both roles: `GET /`, `GET /health`, `GET /api/v1/health`,
`GET /api/v1/metrics`, `GET /api/v1/config`,
`POST /api/v1/admin/config` (admin), `GET /api/v1/sources`,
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
