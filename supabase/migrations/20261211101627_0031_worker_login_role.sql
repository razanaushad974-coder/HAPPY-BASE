-- Dedicated non-human worker LOGIN, separated from the restricted NOLOGIN RPC role.
-- The LOGIN is created NOLOGIN until its password is installed through the secret manager.
-- Membership inherits only the exact RPC grants; SET ROLE is prohibited.
begin;

do $role$
declare
  v_role pg_catalog.pg_roles%rowtype;
begin
  select * into v_role from pg_catalog.pg_roles
   where rolname = 'happy_worker_staging_ai';
  if not found then
    create role happy_worker_staging_ai
      noinherit nologin nosuperuser nocreatedb nocreaterole
      noreplication nobypassrls connection limit 4;
  elsif v_role.rolcanlogin or v_role.rolsuper or v_role.rolcreatedb
     or v_role.rolcreaterole or v_role.rolreplication or v_role.rolbypassrls
     or v_role.rolinherit or v_role.rolconnlimit <> 4 then
    raise exception 'Existing happy_worker_staging_ai role has unsafe attributes';
  end if;
end
$role$;

alter role happy_worker_staging_ai
  set statement_timeout = '30s';
alter role happy_worker_staging_ai
  set idle_in_transaction_session_timeout = '30s';
alter role happy_worker_staging_ai
  set lock_timeout = '5s';
alter role happy_worker_staging_ai
  set search_path = pg_catalog, private;

grant happy_worker_dispatch to happy_worker_staging_ai
  with inherit true, set false, admin false;

do $assert$
declare
  v_membership record;
begin
  select m.inherit_option, m.set_option, m.admin_option
    into v_membership
    from pg_catalog.pg_auth_members m
    join pg_catalog.pg_roles parent on parent.oid = m.roleid
    join pg_catalog.pg_roles member on member.oid = m.member
   where parent.rolname = 'happy_worker_dispatch'
     and member.rolname = 'happy_worker_staging_ai';
  if not found or v_membership.inherit_option is not true
     or v_membership.set_option is not false
     or v_membership.admin_option is not false then
    raise exception 'Worker LOGIN membership boundary is invalid';
  end if;
  if pg_catalog.has_table_privilege(
       'happy_worker_staging_ai', 'public.happy_tenant_records', 'SELECT'
     ) or pg_catalog.has_table_privilege(
       'happy_worker_staging_ai', 'public.happy_tenant_records', 'INSERT'
     ) or pg_catalog.has_table_privilege(
       'happy_worker_staging_ai', 'public.happy_tenant_records', 'UPDATE'
     ) or pg_catalog.has_table_privilege(
       'happy_worker_staging_ai', 'public.happy_tenant_records', 'DELETE'
     ) then
    raise exception 'Worker LOGIN unexpectedly has direct tenant-table privileges';
  end if;
end
$assert$;

commit;
