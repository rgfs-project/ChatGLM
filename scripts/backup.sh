#!/usr/bin/env bash
# Phase 12 backup (SECURITY.md "Backup & restore"): the complete persistent
# state of a ChatGLM instance, minus derived and disposable files.
#
# Usage:
#   scripts/backup.sh [output-prefix]
#
# Environment:
#   DATA_DIR        data directory to back up (default ./data)
#   AGE_RECIPIENT   optional age public key ("age1..." or ssh-ed25519 ...);
#                   when set, the archive is encrypted with age
#                   (https://age-encryption.org). GPG users: run without
#                   AGE_RECIPIENT and encrypt the .tar.gz yourself, or rely
#                   on full-disk encryption — see SECURITY.md.
#
# What is included: everything under $DATA_DIR — users (argon2id hashes),
# conversations (canonical Markdown), attachments, _system/providers.json
# (SECRETS), _system/settings.json, _system/audit.
# What is excluded (derived/disposable, rebuilt or discarded on boot):
#   */index/  */users.index.json  _system/sessions/  _system/generations/
#
# The archive contains secrets and user content — store it accordingly.
set -euo pipefail

DATA_DIR="${DATA_DIR:-./data}"
PREFIX="${1:-chatglm-backup-$(date +%Y%m%d-%H%M%S)}"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="${PREFIX}-${STAMP}.tar.gz"
TMP="${OUT}.partial"

if [ ! -d "$DATA_DIR" ]; then
  echo "backup: DATA_DIR '$DATA_DIR' does not exist" >&2
  exit 1
fi

# Stop the server (or snapshot the filesystem) for a consistent copy: the
# tar is a crash-consistent view taken while files are being written may
# split a concurrent rename — see SECURITY.md "Consistency".
tar --exclude='*/index' \
    --exclude='*/index/*' \
    --exclude='*/users.index.json' \
    --exclude='_system/sessions' \
    --exclude='_system/sessions/*' \
    --exclude='_system/generations' \
    --exclude='_system/generations/*' \
    -czf "$TMP" -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")"

if [ -n "${AGE_RECIPIENT:-}" ]; then
  if ! command -v age >/dev/null 2>&1; then
    echo "backup: AGE_RECIPIENT is set but 'age' is not installed" >&2
    rm -f "$TMP"
    exit 1
  fi
  age -r "$AGE_RECIPIENT" -o "${PREFIX}-${STAMP}.tar.age" "$TMP"
  rm -f "$TMP"
  echo "backup: wrote ${PREFIX}-${STAMP}.tar.age (encrypted)"
else
  mv "$TMP" "$OUT"
  echo "backup: wrote $OUT"
fi
