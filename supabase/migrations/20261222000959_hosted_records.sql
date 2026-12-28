-- Only CodeMap's server key can access application records.
create table public.codemap_records (
  namespace text not null,
  key text not null,
  value jsonb not null,
  revision uuid not null default gen_random_uuid(),
  expires bigint,
  primary key (namespace, key),
  constraint bounded_record check (octet_length(value::text) <= 1048576)
);
alter table public.codemap_records enable row level security;
revoke all on public.codemap_records from public, anon, authenticated;
grant select, insert, update, delete on public.codemap_records to service_role;
create index codemap_records_expiry on public.codemap_records(expires) where expires is not null;
