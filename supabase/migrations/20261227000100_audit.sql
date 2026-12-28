-- The application cannot alter or remove audit events, including by renaming
-- a record, changing its expiry, or cascading an ordinary workspace purge.
begin;
create schema if not exists codemap_private;
revoke all on schema codemap_private from public, anon, authenticated;
revoke all on public.codemap_records from service_role;
grant select, insert, update, delete on public.codemap_records to service_role;

create function codemap_private.audit_record() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare
    item public.codemap_records;
    actor text;
    resource text;
    operation text;
begin
    if tg_op <> 'INSERT' and old.namespace = 'audit' then
        raise exception 'Audit events are append only';
    end if;
    if tg_op = 'UPDATE' and (old.namespace, old.key) is distinct from (new.namespace, new.key) then
        raise exception 'Record identity is immutable';
    end if;
    if tg_op = 'DELETE' then item := old; else item := new; end if;
    if item.namespace = 'audit' then
        new.expires := null;
        new.value := new.value || jsonb_build_object('recordedAt', clock_timestamp());
        return new;
    end if;
    if item.namespace in ('accounts','agents','repositories','organization-directory','workflows','sessions')
        or item.namespace like 'memory:%' then
        operation := item.namespace || '.' || lower(tg_op);
        case item.namespace
            when 'sessions' then actor := item.value #>> '{user,id}';
            when 'accounts' then actor := item.key;
            when 'agents' then
                actor := item.value ->> 'account';
                resource := item.value ->> 'workspace';
                if tg_op = 'UPDATE' and (old.value - 'lastUsed') = (new.value - 'lastUsed') then return new; end if;
            when 'workflows' then
                actor := item.value #>> '{audit,-1,actor}';
                resource := item.key;
                if tg_op = 'UPDATE' and (old.value -> 'audit') is distinct from (new.value -> 'audit') then
                    operation := coalesce(item.value #>> '{audit,-1,action}', operation);
                end if;
            when 'repositories', 'organization-directory' then resource := item.key;
            else
                resource := split_part(item.namespace, ':', 2);
                actor := item.value ->> 'principal';
        end case;
        insert into public.codemap_records(namespace,key,value)
        values ('audit', gen_random_uuid()::text, jsonb_strip_nulls(jsonb_build_object(
            'action',operation,'actor',actor,'resource',resource,'revision',item.revision)));
    end if;
    if tg_op = 'DELETE' then return old; end if;
    return new;
end;
$$;
revoke all on function codemap_private.audit_record() from public, anon, authenticated;
create trigger codemap_record_audit before insert or update or delete on public.codemap_records
    for each row execute function codemap_private.audit_record();
commit;
