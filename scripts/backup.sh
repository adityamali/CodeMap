#!/usr/bin/env bash
# Supply PG* through a protected connection service and a pinned recipient fingerprint.
set -euo pipefail
umask 077
: "${PGDATABASE:?}" "${PGHOST:?}" "${CODEMAP_BACKUP_RECIPIENT:?}" "${1:?output directory}"
[[ "$CODEMAP_BACKUP_RECIPIENT" =~ ^[a-fA-F0-9]{40,64}$ ]] || { echo 'Safety check failed' >&2; exit 1; }
export PGSSLMODE="${PGSSLMODE:-verify-full}"
file=$(mktemp "$1/codemap-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
trap 'rm -f "$file"' EXIT
pg_dump -w -Fc --no-owner --no-acl --data-only --table=public.codemap_records |
    gpg --batch --yes --trust-model always --encrypt --recipient "$CODEMAP_BACKUP_RECIPIENT" --output "$file"
mv "$file" "$file.dump.gpg"
printf '%s\n' "$file.dump.gpg"
