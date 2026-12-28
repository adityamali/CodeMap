#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(mktemp -d /tmp/cm.XXXXXXXX)
export GNUPGHOME="$root/keys" PGHOST="$root" PGDATABASE=postgres PGUSER=drill
mkdir "$GNUPGHOME"
trap 'pg_ctl -D "$root/db" -m immediate stop >/dev/null || true; gpgconf --kill all; rm -rf "$root"' EXIT
initdb -D "$root/db" -U drill -A trust >/dev/null
pg_ctl -D "$root/db" -l "$root/log" -o "-k $root -c listen_addresses='' " start
sql() { psql -Xw -v ON_ERROR_STOP=1 "$@"; }
sql -c 'create role service_role bypassrls; create role anon; create role authenticated;'
sql -f supabase/migrations/*hosted_records.sql
sql -f supabase/migrations/*audit.sql
sql -c "set role service_role; insert into public.codemap_records(namespace,key,value)
values ('sessions','s','{\"user\":{\"id\":\"u\"}}'), ('workflows','gh-1-2','{\"sequence\":1}'),('accounts','u','{\"github\":{\"sealed\":\"sentinel\"}}');"
for operation in "delete from public.codemap_records where namespace='audit'" "update public.codemap_records set expires=1 where namespace='audit'" "truncate public.codemap_records"; do
  if sql -c "set role service_role; $operation"; then exit 1; fi
done
if sql -c 'set role anon; select * from public.codemap_records'; then exit 1; fi
gpg --batch --pinentry-mode loopback --passphrase '' --quick-generate-key 'CodeMap drill <drill@example.invalid>' default default 1d
CODEMAP_BACKUP_RECIPIENT=$(gpg --list-keys --with-colons | awk -F: '$1=="fpr" && !key {key=$10} END {print key}')
export CODEMAP_BACKUP_RECIPIENT
backup=$(bash scripts/backup.sh "$root")
createdb recovery
export PGDATABASE=recovery
sql -f supabase/migrations/*hosted_records.sql
bash scripts/restore.sh "$backup" recovery
[[ $(sql -Atc "select count(*) from public.codemap_records where namespace='audit' and value ? 'recordedAt' and value::text not like '%sentinel%'") == 3 ]] || { echo 'Safety check failed' >&2; exit 1; }
[[ $(sql -Atc "select count(*) from public.codemap_records where namespace='workflows' and value->>'sequence'='1'") == 1 ]] || { echo 'Safety check failed' >&2; exit 1; }
[[ $(sql -Atc "select count(*) from public.codemap_records where namespace='sessions' or value ? 'github'") == 0 ]] || { echo 'Safety check failed' >&2; exit 1; }
if bash scripts/restore.sh "$backup" recovery; then exit 1; fi
echo 'Audit permissions and encrypted recovery passed'
