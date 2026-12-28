#!/usr/bin/env bash
# Restore only to a new isolated project with the initial records migration.
set -euo pipefail
: "${PGDATABASE:?}" "${PGHOST:?}" "${1:?encrypted backup}" "${2:?target database name}"
[[ "$2" == "$PGDATABASE" ]] || { echo 'Safety check failed' >&2; exit 1; }
export PGSSLMODE="${PGSSLMODE:-verify-full}"
umask 077
file=$(mktemp)
trap 'rm -f "$file"' EXIT
gpg --batch --decrypt --output - "$1" > "$file"
[[ $(psql -XwAt -v ON_ERROR_STOP=1 -c "select not exists(select from public.codemap_records) and not exists(select from pg_trigger where tgrelid='public.codemap_records'::regclass and not tgisinternal)") == t ]] || { echo 'Safety check failed' >&2; exit 1; }
pg_restore -w --single-transaction --no-owner --no-acl --data-only -t codemap_records -d "$PGDATABASE" "$file"
# Keep access suspended until administrators reconcile policy and issue fresh grants.
psql -Xw -v ON_ERROR_STOP=1 -c "delete from public.codemap_records where namespace in
 ('sessions','oidc-flows','github-flows','github-sessions','refresh-locks','repository-refresh-locks','agents','organization-directory')
 or namespace like 'conversations:%' or namespace like 'receipts:%';
 update public.codemap_records set value=value-'github',revision=gen_random_uuid() where namespace='accounts';"
psql -Xw -v ON_ERROR_STOP=1 -f "$(dirname "$0")/../supabase/migrations/20261227000100_audit.sql"
