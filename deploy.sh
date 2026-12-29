#!/usr/bin/env bash
# Deploy the unified BOBO backend.
#   ./deploy.sh backup    InstaBox (automated via instabox CLI)
#   ./deploy.sh primary   Uppcoder: prepares an upload bundle + checks health.
#                         Uppcoder has no CLI; upload the bundle files in the
#                         portal file manager (app/server.mjs, app/lib/*.mjs,
#                         app/role.txt, app/tg-owner-chat-id.txt), saving
#                         server.mjs last (--watch restarts the app).
#   ./deploy.sh all       backup, then primary bundle
# Data files on the servers (config.json, queues, library/, secret txt
# files, admin-user.json / admin-setup.json owner-password state) are
# never overwritten by this script: only lib/*.mjs, server.mjs, role.txt
# and peer-url.txt are pushed.
set -euo pipefail
cd "$(dirname "$0")"
TS=$(date +%Y%m%d%H%M%S)
INSTABOX_CLI="${INSTABOX_CLI:-$HOME/workspace/tools/instabox-cli/node_modules/.bin/instabox}"
BOX="${INSTABOX_BOX:-ihor-muse}"
REMOTE_DIR="/data/home/workspace/bobo-backend"
BACKUP_URL="https://8787-agrjzewqxkuglos75h7emni7o4.instabox.tech"
PRIMARY_URL="https://vyjemfb8-express-my-first-app.apps-5.websson.cloud"

check_syntax() {
  for f in server.mjs lib/*.mjs gateway/worker.mjs; do node --check "$f"; done
  echo "syntax ok"
}

deploy_backup() {
  check_syntax
  echo "== backup current server files on $BOX =="
  "$INSTABOX_CLI" exec "$BOX" -- bash -c "
    set -e; cd $REMOTE_DIR
    mkdir -p backups-deploy/$TS/lib
    cp -a server.mjs backups-deploy/$TS/ 2>/dev/null || true
    cp -a lib/*.mjs backups-deploy/$TS/lib/ 2>/dev/null || true
    cp -a role.txt backups-deploy/$TS/ 2>/dev/null || true
    ls backups-deploy/$TS"
  echo "== upload unified source =="
  "$INSTABOX_CLI" exec "$BOX" -- mkdir -p "$REMOTE_DIR/lib"
  for f in lib/*.mjs; do
    "$INSTABOX_CLI" push "$BOX" "$f" "$REMOTE_DIR/$f"
  done
  printf 'backup\n' > /tmp/bobo-role-backup.txt
  "$INSTABOX_CLI" push "$BOX" /tmp/bobo-role-backup.txt "$REMOTE_DIR/role.txt"
  printf '%s\n' "$PRIMARY_URL" > /tmp/bobo-peer-url.txt
  "$INSTABOX_CLI" push "$BOX" /tmp/bobo-peer-url.txt "$REMOTE_DIR/peer-url.txt"
  "$INSTABOX_CLI" push "$BOX" server.mjs "$REMOTE_DIR/server.mjs"
  echo "== restart + health check =="
  "$INSTABOX_CLI" exec "$BOX" -- sudo systemctl restart bobo-backend
  sleep 2
  if curl -fsS -m 30 "$BACKUP_URL/health" | grep -q '"role": "backup"'; then
    curl -fsS -m 30 "$BACKUP_URL/api/v1/library/status"; echo
    echo "backup deploy ok (rollback: restore backups-deploy/$TS on the box, restart bobo-backend)"
  else
    echo "HEALTH CHECK FAILED - rolling back" >&2
    "$INSTABOX_CLI" exec "$BOX" -- bash -c "
      cd $REMOTE_DIR
      cp -a backups-deploy/$TS/server.mjs . 2>/dev/null || true
      cp -a backups-deploy/$TS/lib/*.mjs lib/ 2>/dev/null || rm -f lib/*.mjs
      sudo systemctl restart bobo-backend"
    curl -fsS -m 30 "$BACKUP_URL/health"; echo
    echo "rolled back" >&2
    exit 1
  fi
}

deploy_primary_bundle() {
  check_syntax
  local bundle="dist-primary-$TS"
  mkdir -p "$bundle/lib"
  cp server.mjs "$bundle/"
  cp lib/*.mjs "$bundle/lib/"
  printf 'primary\n' > "$bundle/role.txt"
  printf '%s\n' "$BACKUP_URL" > "$bundle/peer-url.txt"
  cat > "$bundle/UPLOAD-INSTRUCTIONS.txt" <<'EOF'
Uppcoder portal -> stack my-first-app -> file manager -> app/
1. Back up current app/server.mjs (download or copy to server.mjs.bak-<time>).
2. Create app/lib/ and upload lib/*.mjs from this bundle.
3. Upload role.txt (contains: primary) and peer-url.txt (backup host address,
   used by the admin panel for cross-host status/config sync/lyric fixes).
4. Create app/tg-owner-chat-id.txt containing only the owner's numeric
   Telegram chat id (kept out of the public repo on purpose).
5. Upload server.mjs LAST (--watch restarts the app on save).
6. Do NOT overwrite config.json, tg-queue.json, photon-sms-queue.json,
   tg-bot-messages.json, admin-snapshot.json, admin-user.json,
   admin-setup.json, bobo.db (SQLite, created on
   first start by importing the JSON files), or any *-token.txt /
   *-secret.txt file.
7. Verify: GET /api/v1/health shows role=primary, tgBot.tokenConfigured=true,
   cleanupEnabled=true, buttons=true, photonSms.secretConfigured=true,
   storage=sqlite (or storage=file if this host's Node lacks node:sqlite —
   behaviour is then identical to before, report which one it shows).
   Then open /admin, log in with the admin token, check the overview shows
   both hosts.
Rollback: restore the backed-up server.mjs (and remove app/lib if desired),
save, verify /api/v1/health again.
EOF
  echo "primary bundle ready: $bundle (upload via Uppcoder portal file manager)"
  echo "current primary health:"
  curl -fsS -m 30 "$PRIMARY_URL/api/v1/health"; echo
}

case "${1:-all}" in
  backup) deploy_backup ;;
  primary) deploy_primary_bundle ;;
  all) deploy_backup; deploy_primary_bundle ;;
  *) echo "usage: $0 [backup|primary|all]" >&2; exit 2 ;;
esac
