#!/usr/bin/env bash
# Phase 12 restore (SECURITY.md "Backup & restore"): unpack a ChatGLM backup
# into a FRESH DATA_DIR, then start the server and verify (users, chats,
# attachments) — the full procedure is tested in `npm test` (backup restore
# round trip) and exercised end-to-end by `npm run verify`.
#
# Usage:
#   scripts/restore.sh <archive> [dest-dir]
#
# Archives created with AGE_RECIPIENT (.tar.age) are decrypted first; set
# AGE_IDENTITY_FILE to the identity (private key) file path.
#
# Restore into an EMPTY directory only — never over a live data dir.
set -euo pipefail

ARCHIVE="${1:?usage: restore.sh <archive> [dest-dir]}"
DEST="${2:-./restored-data}"
AGE_IDENTITY_FILE="${AGE_IDENTITY_FILE:-}"

if [ -e "$DEST" ] && [ -n "$(ls -A "$DEST" 2>/dev/null)" ]; then
  echo "restore: destination '$DEST' exists and is not empty" >&2
  exit 1
fi

mkdir -p "$DEST"

case "$ARCHIVE" in
  *.tar.age)
    if ! command -v age >/dev/null 2>&1; then
      echo "restore: encrypted archive but 'age' is not installed" >&2
      exit 1
    fi
    if [ -n "$AGE_IDENTITY_FILE" ]; then
      age -d -i "$AGE_IDENTITY_FILE" "$ARCHIVE" | tar -xzf - -C "$DEST" --strip-components=1
    else
      age -d "$ARCHIVE" | tar -xzf - -C "$DEST" --strip-components=1
    fi
    ;;
  *.tar.gz|*.tgz)
    tar -xzf "$ARCHIVE" -C "$DEST" --strip-components=1
    ;;
  *)
    echo "restore: unknown archive type for '$ARCHIVE' (expected .tar.gz or .tar.age)" >&2
    exit 1
    ;;
esac

# Derived state is rebuilt on boot (INV-11); recreate the empty dirs so the
# first boot is tidy.
mkdir -p "$DEST"/_system/sessions "$DEST"/_system/generations 2>/dev/null || true

echo "restore: data restored into $DEST"
echo "restore: next: DATA_DIR=$DEST npm start   (then log in — sessions are not part of backups)"
