-- HAPPY atomic mission-graph RPC owner and least-privilege ACL candidate.
-- STATUS: DESIGN ONLY. NOT AN ORDERED MIGRATION. DO NOT APPLY TO HOSTED/SHARED/PRODUCTION.
--
-- Prerequisites: canonical tenant identity baseline, tenant persistence schema,
-- tenant scope owner role, authenticated JWT subject accessor, and tenant-scope
-- owner privilege candidate (including owner RLS policies) have been reviewed
-- and replayed in a disposable PostgreSQL 17/Supabase environment.
--
-- Reuses happy_tenant_scope_rpc_owner. This role must remain NOLOGIN, NOINHERIT,
-- NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS. It receives
-- only the tenant-record columns and lock helper privileges already defined by
-- the tenant-scope owner privilege candidate.
--
-- These RPCs are callable only by authenticated JWT users. No direct table
-- DML, service_role grant, worker identity, or tenant bypass is introduced.

begin;

do $role_guard$
declare
  v_role pg_catalog.pg_roles%rowtype;
begin
  select * into v_role
    from pg_catalog.pg_roles
   where rolname = 'happy_tenant_scope_rpc_owner';

  if not found
     or v_role.rolcanlogin
     or v_role.rolsuper
     or v_role.rolcreatedb
     or v_role.rolcreaterole
     or v_role.rolreplication
     or v_role.rolbypassrls
     or v_role.rolinherit then
    raise exception 'HAPPY tenant RPC owner role is missing or has unsafe attributes';
  end if;
end
$role_guard$;

-- PostgreSQL requires CREATE on the target schema for ownership transfer.
-- The privilege is temporary and removed before this transaction commits.
grant create on schema public to happy_tenant_scope_rpc_owner;

alter function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  owner to happy_tenant_scope_rpc_owner;
alter function public.happy_transition_mission_task_atomic(
  uuid, uuid, text, text, bigint, bigint, jsonb, jsonb, text
) owner to happy_tenant_scope_rpc_owner;

revoke create on schema public from happy_tenant_scope_rpc_owner;

-- SECURITY DEFINER executes with the narrowly privileged NOLOGIN owner.
-- Keep a fixed search_path in each function; all non-pg_catalog objects are
-- schema-qualified in the function bodies.
revoke all on function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.happy_transition_mission_task_atomic(
  uuid, uuid, text, text, bigint, bigint, jsonb, jsonb, text
) from public, anon, authenticated, service_role;

grant execute on function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  to authenticated;
grant execute on function public.happy_transition_mission_task_atomic(
  uuid, uuid, text, text, bigint, bigint, jsonb, jsonb, text
) to authenticated;

do $acl_assertions$
begin
  if pg_catalog.pg_get_userbyid((
       select p.proowner from pg_catalog.pg_proc p
       join pg_catalog.pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'happy_create_mission_graph'
     )) is distinct from 'happy_tenant_scope_rpc_owner'
     or pg_catalog.pg_get_userbyid((
       select p.proowner from pg_catalog.pg_proc p
       join pg_catalog.pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'happy_transition_mission_task_atomic'
     )) <> 'happy_tenant_scope_rpc_owner' then
    raise exception 'Mission graph RPC owner mismatch';
  end if;

  if not has_function_privilege(
       'authenticated',
       'public.happy_create_mission_graph(uuid,uuid,jsonb,jsonb)',
       'EXECUTE'
     )
     or not has_function_privilege(
       'authenticated',
       'public.happy_transition_mission_task_atomic(uuid,uuid,text,text,bigint,bigint,jsonb,jsonb,text)',
       'EXECUTE'
     ) then
    raise exception 'Authenticated mission graph RPC EXECUTE grant missing';
  end if;

  if has_function_privilege('anon',
       'public.happy_create_mission_graph(uuid,uuid,jsonb,jsonb)', 'EXECUTE')
     or has_function_privilege('service_role',
       'public.happy_create_mission_graph(uuid,uuid,jsonb,jsonb)', 'EXECUTE')
     or has_function_privilege('anon',
       'public.happy_transition_mission_task_atomic(uuid,uuid,text,text,bigint,bigint,jsonb,jsonb,text)', 'EXECUTE')
     or has_function_privilege('service_role',
       'public.happy_transition_mission_task_atomic(uuid,uuid,text,text,bigint,bigint,jsonb,jsonb,text)', 'EXECUTE') then
    raise exception 'Mission graph RPC is executable by anon or service_role';
  end if;

  if has_schema_privilege('happy_tenant_scope_rpc_owner', 'public', 'CREATE') then
    raise exception 'Mission graph RPC owner retained temporary schema CREATE';
  end if;

  if has_table_privilege('authenticated', 'public.happy_tenant_records', 'INSERT')
     or has_table_privilege('authenticated', 'public.happy_tenant_records', 'UPDATE')
     or has_table_privilege('authenticated', 'public.happy_tenant_records', 'DELETE') then
    raise exception 'Authenticated role has direct tenant-record DML';
  end if;
end
$acl_assertions$;

commit;