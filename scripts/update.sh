#!/usr/bin/env bash
# Safe updates for the Docker install: back up every database, then rebuild and restart the container, keeping
# the data volume. Never deletes the volume (it has no "down -v" anywhere).
#
#   scripts/update.sh                   back up, build this folder's code, restart, check it is healthy
#   scripts/update.sh --backup-only     back up now, while the app keeps running
#   scripts/update.sh --rollback        go back to the version that ran before the last update
#   scripts/update.sh --restore DIR     put the data from a backup folder back (asks first; backs up the current data)
#   add --yes to skip the questions
#
# Backups go to ./backups/<date>-<label>/ (git-ignored), outside the Docker volume, so they survive even if the
# volume is lost. Each holds accounts.db, tracker.db (the single-user tracker, if any) and tenants/u<id>.db.
#
# Settings (environment): PROJECT (compose project, default "defi"), BACKUP_DIR (default ./backups), and the usual
# HOST_PORT / CONTAINER_NAME for docker compose.
set -euo pipefail

cd "$(dirname "$0")/.."
PROJECT="${PROJECT:-defi}"
SERVICE=defi-tracker                       # the service name in docker-compose.yml
IMAGE=bitblock-defi-tracker:latest          # the image name in docker-compose.yml
ROLLBACK_IMAGE="bitblock-defi-tracker:rollback-$PROJECT"
VOLUME="${PROJECT}_defi-data"
BACKUP_DIR="${BACKUP_DIR:-backups}"
compose() { docker compose -p "$PROJECT" "$@"; }

say() { printf '%s\n' "$@"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
confirm() { # $1 = question; --yes answers yes
  [ "$YES" = 1 ] && return 0
  [ -t 0 ] || fail "$1 Run again with --yes to confirm."
  printf '%s [y/N] ' "$1"; read -r a; case "$a" in y|Y|yes|YES) return 0 ;; *) say 'Stopped; nothing was changed.'; exit 1 ;; esac
}

MODE=update YES=0 RESTORE_FROM=
while [ $# -gt 0 ]; do
  case "$1" in
    --backup-only) MODE=backup ;;
    --rollback) MODE=rollback ;;
    --restore) MODE=restore; RESTORE_FROM="${2:-}"; [ -n "$RESTORE_FROM" ] || fail '--restore needs a backup folder.'; shift ;;
    --yes|-y) YES=1 ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) fail "unknown option $1 (see --help)" ;;
  esac
  shift
done

docker info >/dev/null 2>&1 || fail 'Docker is not running.'
container() { compose ps -aq "$SERVICE" 2>/dev/null | head -1; }
running() { local c; c=$(container); [ -n "$c" ] && [ "$(docker inspect -f '{{.State.Running}}' "$c")" = true ]; }
version_of() { docker run --rm --entrypoint node "$1" -p "require('/app/package.json').version" 2>/dev/null || echo '?'; }
volume_exists() { docker volume inspect "$VOLUME" >/dev/null 2>&1; }

# Copies every database out of the volume with SQLite's VACUUM INTO (a consistent copy, safe while the app runs),
# checks each copy, and writes them to BACKUP_DIR/<date>-<label>/. Prints the folder; prints nothing if there is
# no data yet.
BACKUP_JS='
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const out = process.argv[1];
fs.mkdirSync(out + "/tenants", { recursive: true });
const files = ["accounts.db", "tracker.db"].filter((f) => fs.existsSync("/data/" + f));
if (fs.existsSync("/data/tenants")) for (const f of fs.readdirSync("/data/tenants").sort()) if (/^u\d+\.db$/.test(f)) files.push("tenants/" + f);
const count = (db, sql) => { try { return db.prepare(sql).get().n; } catch { return "?"; } };
const lines = [];
for (const f of files) {
  const db = new DatabaseSync("/data/" + f);
  db.exec(`VACUUM INTO \x27${out}/${f}\x27`);
  db.close();
  const copy = new DatabaseSync(`${out}/${f}`, { readOnly: true });
  const check = copy.prepare("PRAGMA integrity_check").get().integrity_check;
  if (check !== "ok") throw new Error(`${f}: the copy failed its integrity check (${check})`);
  lines.push(f === "accounts.db" ? `${f}: ${count(copy, "SELECT COUNT(*) n FROM users")} customer account(s)`
    : `${f}: ${count(copy, "SELECT COUNT(*) n FROM positions")} position(s)`);
  copy.close();
}
fs.writeFileSync(out + "/CONTENTS.txt", lines.join("\n") + "\n");
console.error(files.length ? `  ${lines.join("\n  ")}` : "  (no data yet)");
'
# Runs inside the app's container while it runs; otherwise in a one-off container of image $2 on the same volume.
BACKUP_SH='o=$(mktemp -d) && node --disable-warning=ExperimentalWarning -e "$0" "$o" && tar -C "$o" -cf - .; s=$?; rm -rf "$o"; exit $s'
backup() { # $1 = label, $2 = image to use when the app is not running
  volume_exists || { say 'No data volume yet: nothing to back up.' >&2; return 0; }
  local dest; dest="$BACKUP_DIR/$(date +%Y-%m-%d_%H%M%S)-$1"
  mkdir -p "$dest"
  say "Backing up the data to $dest ..." >&2
  if running; then docker exec -u node "$(container)" sh -c "$BACKUP_SH" "$BACKUP_JS"
  else docker run --rm --user node -v "$VOLUME:/data" --entrypoint sh "$2" -c "$BACKUP_SH" "$BACKUP_JS"
  fi | tar -C "$dest" -xf - || { rm -rf "$dest"; fail 'the backup failed; nothing else was done.'; }
  if [ -z "$(find "$dest" -name '*.db' -print -quit)" ]; then rm -rf "$dest"; return 0; fi
  printf '%s' "$dest"
}

wait_healthy() { # waits up to 60 s for /healthz inside the new container
  local c i
  for i in $(seq 1 60); do
    c=$(container)
    if [ -n "$c" ]; then
      # Not running, or already restarted by Docker after a crash: it is not going to come up.
      [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$c")" = 'true 0' ] || break
      docker exec "$c" wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1 && return 0
    fi
    sleep 1
  done
  say '' 'The new container is not answering. Its last log lines:' >&2
  [ -n "$c" ] && docker logs --tail 15 "$c" >&2 || true
  return 1
}

started() { # prints the address lines from the log
  local c; c=$(container)
  docker logs "$c" 2>&1 | grep -E 'is running|Back office|First sign-in' | tail -3 || true
}

case "$MODE" in
backup)
  dest=$(backup manual "$IMAGE")
  if [ -n "$dest" ]; then say "Done: $dest"; fi
  ;;

update)
  volume_exists || confirm "There is no data volume \"$VOLUME\" yet, so the app will start empty. Is this a first install?"
  new_version=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' package.json | head -1)
  old_version='(not running)'
  c=$(container)
  if [ -n "$c" ]; then
    running && old_version=$(docker exec "$c" node -p "require('/app/package.json').version" 2>/dev/null || echo '?')
    # Remember exactly what runs now, for --rollback. If Docker no longer has that image, keep an existing rollback
    # image only if it is the same version; never leave an older one that --rollback would jump back to.
    if ! docker tag "$(docker inspect -f '{{.Image}}' "$c")" "$ROLLBACK_IMAGE" 2>/dev/null; then
      if docker image inspect "$ROLLBACK_IMAGE" >/dev/null 2>&1 && [ "$(version_of "$ROLLBACK_IMAGE")" = "$old_version" ]; then :
      else
        docker image rm "$ROLLBACK_IMAGE" >/dev/null 2>&1 || true
        say "Note: Docker no longer has the image of the running version, so --rollback won't be possible after this update. The data backup is still made."
      fi
    fi
  fi
  say "Updating \"$PROJECT\": $old_version -> $new_version (code in $(pwd))"
  say 'Building the new image (the app keeps running meanwhile) ...'
  compose build --quiet || fail 'the build failed; the running app was not touched.'
  if running; then say 'Stopping the app for the backup ...'; compose stop >/dev/null 2>&1; fi
  dest=$(backup "before-$new_version" "$IMAGE") || { say 'The backup failed, so the update stopped here. Starting the app again as it was ...'; compose start >/dev/null 2>&1 || true; exit 1; }
  say 'Starting the new version ...'
  compose up -d --no-build 2>&1 | grep -v '^ *$' || true
  if ! wait_healthy; then
    say '' "The update did not start. Your data is untouched${dest:+, and backed up in $dest}." \
      "To go back to the previous version: scripts/update.sh --rollback"
    exit 1
  fi
  say '' "Updated to $new_version."; started
  if [ -n "$dest" ]; then say "Backup of the data before the update: $dest"; fi
  ;;

rollback)
  docker image inspect "$ROLLBACK_IMAGE" >/dev/null 2>&1 || fail 'there is no earlier version to go back to (no update has been made with this script).'
  back_to=$(version_of "$ROLLBACK_IMAGE")
  confirm "Go back to version $back_to? The data stays as it is now."
  if running; then compose stop >/dev/null 2>&1; fi
  dest=$(backup "before-rollback" "$ROLLBACK_IMAGE") || { compose start >/dev/null 2>&1 || true; exit 1; }
  docker tag "$ROLLBACK_IMAGE" "$IMAGE"
  compose up -d --no-build 2>&1 | grep -v '^ *$' || true
  wait_healthy || fail "version $back_to did not start either. Restore a backup with --restore."
  say '' "Back on version $back_to."; started
  if [ -n "$dest" ]; then say "Backup of the data before going back: $dest"; fi
  say 'If that version cannot read data written by the newer one, restore the backup taken before the update:' \
      "  scripts/update.sh --restore $BACKUP_DIR/<date>-before-<version>"
  ;;

restore)
  [ -f "$RESTORE_FROM/accounts.db" ] || [ -f "$RESTORE_FROM/tracker.db" ] || fail "$RESTORE_FROM is not a backup folder made by this script."
  say "This replaces ALL current data of \"$PROJECT\" (every account and tracker) with the backup in $RESTORE_FROM:"
  sed 's/^/  /' "$RESTORE_FROM/CONTENTS.txt" 2>/dev/null || true
  confirm 'The current data is backed up first. Restore?'
  [ -n "$(container)" ] || fail "there is no \"$SERVICE\" container in project \"$PROJECT\"."
  docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "the image $IMAGE is missing; run scripts/update.sh first."
  img=$IMAGE
  if running; then compose stop >/dev/null 2>&1; fi
  dest=$(backup "before-restore" "$img") || { compose start >/dev/null 2>&1 || true; exit 1; }
  # Remove the current databases (and their -wal/-shm files, which must never be paired with another file), then
  # unpack the backup. Old backup-*.db files in the volume are left alone.
  # COPYFILE_DISABLE stops macOS tar from adding "._" metadata files; any that slip through are removed.
  (cd "$RESTORE_FROM" && COPYFILE_DISABLE=1 tar -cf - $(ls accounts.db tracker.db 2>/dev/null) $( [ -d tenants ] && echo tenants )) |
    docker run -i --rm --user node -v "$VOLUME:/data" --entrypoint sh "$img" -c \
      'set -e; rm -f /data/accounts.db* /data/tracker.db /data/tracker.db-wal /data/tracker.db-shm; rm -rf /data/tenants
       tar -C /data -xf -; mkdir -p /data/tenants; rm -f /data/._* /data/tenants/._*' \
    || fail "the restore failed. The data from before is in ${dest:-(no backup: there was no data)}; restore it with --restore."
  compose up -d --no-build 2>&1 | grep -v '^ *$' || true
  wait_healthy || fail "the app did not start after the restore. The data from before is in ${dest:-?}."
  say '' "Restored from $RESTORE_FROM."; started
  if [ -n "$dest" ]; then say "The data from just before the restore is in $dest"; fi
  ;;
esac
