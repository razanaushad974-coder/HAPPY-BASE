-- HAPPY restricted worker SECURITY DEFINER owner privileges and DB-derived
-- tenant-scope policy helper (DESIGN DRAFT ONLY).
-- Apply after 20261122_worker_principal_registry_candidate.sql and before
-- worker scope-list / scheduler / execution-invocation owner candidates.
-- This does not create LOGIN roles or grant worker RPC execution.

begin;

-- The registry function owner can read only the canonical worker/tenant
-- authorization tables. UPDATE is column-scoped solely because SELECT FOR
-- SHARE requires UPDATE privilege; the RLS lock policies still constrain rows.
grant usage on schema private to happy_worker_registry_owner;
grant select on
  private.happy_worker_principal_registry,
  private.happy_worker_tenant_grants,
  private.organizations,
  private.workspaces,
  private.organization_memberships,
  private.workspace_memberships
to happy_worker_registry_owner;
grant update (enabled) on
  private.happy_worker_principal_registry,
  private.happy_worker_tenant_grants
to happy_worker_registry_owner;
grant update (status) on
  private.organizations,
  private.workspaces,
  private.organization_memberships,
  private.workspace_memberships
to happy_worker_registry_owner;

-- Transfer the two DB-side authorization helpers to the restricted owner.
-- Temporary CREATE is needed by PostgreSQL for ALTER FUNCTION OWNER.
grant create on schema private to happy_worker_registry_owner;
alter function private.happy_require_worker_principal(text)
  owner to happy_worker_registry_owner;
alter function private.happy_require_worker_tenant_scope(uuid,uuid,uuid,uuid,text)
  owner to happy_worker_registry_owner;
revoke create on schema private from happy_worker_registry_owner;

-- The ledger's RLS policies need a narrow boolean predicate that derives the
-- worker principal from session_user and then invokes the existing canonical
-- tenant-scope helper. Do not duplicate membership/tenant authorization here.
grant usage on schema private to happy_worker_scheduler_rpc_owner;
grant execute on function private.happy_require_worker_principal(text)
  to happy_worker_scheduler_rpc_owner;
grant execute on function private.happy_require_worker_tenant_scope(uuid,uuid,uuid,uuid,text)
  to happy_worker_scheduler_rpc_owner;

create or replace function private.happy_worker_tenant_scope_policy(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_required_capability text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $worker_scope_policy$
declare
  v_worker_principal_id uuid;
begin
  if p_organization_id is null
     or p_workspace_id is null
     or p_user_id is null
     or p_required_capability is null
     or p_required_capability not in ('CONTROL','VERIFY') then
    return false;
  end if;

  select principal.worker_principal_id
    into v_worker_principal_id
    from private.happy_require_worker_principal(p_required_capability) principal;

  if v_worker_principal_id is null then
    return false;
  end if;

  perform private.happy_require_worker_tenant_scope(
    v_worker_principal_id,
    p_organization_id,
    p_workspace_id,
    p_user_id,
    p_required_capability
  );

  return true;
exception
  when sqlstate '42501' or sqlstate '22023' then
    return false;
end;
$worker_scope_policy$;

revoke all on function private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)
  from public, anon, authenticated, service_role;

grant create on schema private to happy_worker_scheduler_rpc_owner;
alter function private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)
  owner to happy_worker_scheduler_rpc_owner;
revoke create on schema private from happy_worker_scheduler_rpc_owner;

do $assert_owner_privileges$
declare
  v_registry record;
  v_scheduler record;
begin
  select rolcanlogin, rolinherit, rolsuper, rolcreaterole, rolcreatedb,
         rolreplication, rolbypassrls
    into v_registry
    from pg_catalog.pg_roles
   where rolname = 'happy_worker_registry_owner';
  select rolcanlogin, rolinherit, rolsuper, rolcreaterole, rolcreatedb,
         rolreplication, rolbypassrls
    into v_scheduler
    from pg_catalog.pg_roles
   where rolname = 'happy_worker_scheduler_rpc_owner';

  if v_registry.rolcanlogin is distinct from false
     or v_registry.rolinherit is distinct from false
     or v_registry.rolsuper is distinct from false
     or v_registry.rolcreaterole is distinct from false
     or v_registry.rolcreatedb is distinct from false
     or v_registry.rolreplication is distinct from false
     or v_registry.rolbypassrls is distinct from false
     or v_scheduler.rolcanlogin is distinct from false
     or v_scheduler.rolinherit is distinct from false
     or v_scheduler.rolsuper is distinct from false
     or v_scheduler.rolcreaterole is distinct from false
     or v_scheduler.rolcreatedb is distinct from false
     or v_scheduler.rolreplication is distinct from false
     or v_scheduler.rolbypassrls is distinct from false then
    raise exception 'HAPPY_WORKER_FUNCTION_OWNER_ROLE_NOT_LEAST_PRIVILEGE';
  end if;

  if has_table_privilege('happy_worker_dispatch',
       'private.happy_worker_principal_registry','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_worker_tenant_grants','SELECT')
     or has_table_privilege('happy_worker_verify',
       'private.happy_worker_principal_registry','SELECT')
     or has_table_privilege('happy_worker_verify',
       'private.happy_worker_tenant_grants','SELECT')
     or has_table_privilege('authenticated',
       'private.happy_worker_principal_registry','SELECT')
     or has_table_privilege('service_role',
       'private.happy_worker_principal_registry','SELECT')
     or has_function_privilege('authenticated',
       'private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)','EXECUTE')
     or has_function_privilege('service_role',
       'private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)','EXECUTE') then
    raise exception 'HAPPY_WORKER_OWNER_PRIVILEGE_BOUNDARY_FAILED';
  end if;
end
$assert_owner_privileges$;

commit;
