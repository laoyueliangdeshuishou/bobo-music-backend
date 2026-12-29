#!/usr/bin/env bash
# Daily backup of BOBO backend data to the local machine.
#   ./backup.sh [YYYY-MM-DD]
# Pulls, into ../backups/<date>/:
#   backup/   InstaBox: config.json, bobo.db (SQLite), library index + lyrics + overrides
#             (cover image files are NOT copied: they are re-fetchable from
#             NetEase by coverUrl in library/songs.json + covers/meta.json;
#             override covers ARE copied because they are manual fixes)
#   primary/  Uppcoder: config + queues via admin API when ADMIN_TOKEN is
#             set in the environment; otherwise records what to fetch.
# Secret files are never backed up by this script.
set -euo pipefail
cd "$(dirname "$0")"
DATE="${1:-$(date +%F)}"
DEST="../backups/$DATE"
INSTABOX_CLI="${INSTABOX_CLI:-$HOME/workspace/tools/instabox-cli/node_modules/.bin/instabox}"
BOX="${INSTABOX_BOX:-ihor-muse}"
REMOTE_DIR="/data/home/workspace/bobo-backend"
PRIMARY_URL="https://vyjemfb8-express-my-first-app.apps-5.websson.cloud"
mkdir -p "$DEST/backup" "$DEST/primary"

echo "== InstaBox library/config backup =="
"$INSTABOX_CLI" exec "$BOX" -- bash -c "
  set -e; cd $REMOTE_DIR
  tar -czf /tmp/bobo-backup.tgz \
    config.json role.txt bobo.db \
    library/songs.json library/queue.json library/covers/meta.json \
    library/lyrics library/overrides 2>/dev/null || \
  tar -czf /tmp/bobo-backup.tgz config.json library/songs.json library/queue.json library/covers/meta.json library/lyrics library/overrides
  ls -la /tmp/bobo-backup.tgz"
"$INSTABOX_CLI" pull "$BOX" /tmp/bobo-backup.tgz "$DEST/backup/bobo-backup.tgz"
tar -tzf "$DEST/backup/bobo-backup.tgz" > "$DEST/backup/manifest.txt"
echo "manifest:"; cat "$DEST/backup/manifest.txt"

echo "== Uppcoder primary backup =="
curl -fsS -m 30 "$PRIMARY_URL/api/v1/config" > "$DEST/primary/config.json"
curl -fsS -m 30 "$PRIMARY_URL/api/v1/tg-queue/count" > "$DEST/primary/tg-queue-count.json" || true
if [ -n "${ADMIN_TOKEN:-}" ]; then
  curl -fsS -m 30 -H "Authorization: Bearer $ADMIN_TOKEN" \
    "$PRIMARY_URL/api/v1/tg-queue" > "$DEST/primary/tg-queue-pending.json"
  curl -fsS -m 30 -H "Authorization: Bearer $ADMIN_TOKEN" \
    "$PRIMARY_URL/api/v1/photon-sms/recent" > "$DEST/primary/photon-sms-recent.json"
  echo "admin queues backed up"
else
  echo "ADMIN_TOKEN not set: skipped tg-queue/photon queue contents (config + counts saved)"
fi

echo "== verify backup readable =="
python3 - "$DEST" <<'PY'
import json, pathlib, sys, tarfile
dest = pathlib.Path(sys.argv[1])
with tarfile.open(dest/"backup/bobo-backup.tgz") as t:
    names = t.getnames()
    for n in names:
        if n.endswith(".json"):
            json.loads(t.extractfile(n).read().decode("utf-8"))
    print(f"tar ok: {len(names)} entries, all JSON parseable")
    if "bobo.db" in names:
        import sqlite3, tempfile, os
        with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as f:
            f.write(t.extractfile("bobo.db").read()); dbpath = f.name
        try:
            con = sqlite3.connect(f"file:{dbpath}?mode=ro", uri=True)
            ok = con.execute("PRAGMA integrity_check").fetchone()[0]
            tables = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
            print(f"sqlite ok: integrity={ok} tables={tables}")
            assert ok == "ok"
        finally:
            os.unlink(dbpath)
for f in sorted((dest/"primary").glob("*.json")):
    json.loads(f.read_text())
    print("json ok:", f.name)
PY
echo "backup done: $DEST"
