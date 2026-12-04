#!/usr/bin/env bash
# Create a clean tar.gz backup of the encrypted server DATA_DIR
# (excludes temporary staging chunks and *.tmp files).
#
# Usage:
#   ./tools/backup-data.sh [DATA_DIR] [BACKUP_DIR]
#   DATA_DIR defaults to ./server/data
#   BACKUP_DIR defaults to ./backups

set -euo pipefail

DATA_DIR="${1:-$(cd "$(dirname "$0")/.." && pwd)/server/data}"
BACKUP_DIR="${2:-$(cd "$(dirname "$0")/.." && pwd)/backups}"

if [[ ! -d "$DATA_DIR" ]]; then
  echo "Error: DATA_DIR not found: $DATA_DIR" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$BACKUP_DIR/e2ee-sync-data-$STAMP.tar.gz"

tar -C "$DATA_DIR" \
  --exclude='./staging' \
  --exclude='./*.tmp' \
  --exclude='*.tmp' \
  -czf "$OUT" .

echo "Backup created: $OUT ($(du -h "$OUT" | cut -f1))"
