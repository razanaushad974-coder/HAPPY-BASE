-- HAPPY worker tenant-scope discovery RPC (DESIGN DRAFT ONLY)
-- Date: 2026-12-04
--
-- Depends on 20261122_worker_principal_registry_candidate.sql and the
-- operator-provisioned NOLOGIN happy_worker_registry_owner role.
-- This function exposes only active CONTROL tenant grants for the worker
-- authenticated by PostgreSQL session_user. It is not an API/user endpoint.
--
-- The caller still rechecks each returned scope in every scheduler/outbox RPC.
-- A stale list is therefore a scheduling hint, never an authorization grant.

begin;

create or replace function private.happy_worker_list_authorized_tenant_scopes()
returns table (
  worker_principal_id uuid,
  organization_id uuid,
  workspace_id uuid,
  user_id uuid
)
language plpgsql
security definer
set search_path = pg_catalog
as $worker_scope_list$
declare
  v_principal_id uuid;
begin
  select principal.worker_principal_id
    into v_principal_id
    from private.happy_require_worker_principal('CONTROL') principal;

  if v_principal_id is null then
    raise exception 'WORKER_PRINCIPAL_NOT_REGISTERED_OR_CONTROL_DENIED'
      using errcode = '42501';
  end if;

  return query
    select g.worker_principal_id,
           g.organization_id,
           g.workspace_id,
           g.user_id
      from private.happy_worker_tenant_grants g
      join private.organizations o
        on o.organization_id = g.organization_id
       and o.status = 'ACTIVE'
      join private.workspaces w
        on w.organization_id = g.organization_id
       and w.workspace_id = g.workspace_id
       and w.status = 'ACTIVE'
      join private.organization_memberships om
        on om.organization_id = g.organization_id
       and om.user_id = g.user_id
       and om.status = 'ACTIVE'
      join private.workspace_memberships wm
        on wm.organization_id = g.organization_id
       and wm.workspace_id = g.workspace_id
       and wm.user_id = g.user_id
       and wm.status = 'ACTIVE'
     where g.worker_principal_id = v_principal_id
       and g.enabled = true
       and g.capabilities @> array['CONTROL']::text[]
     order by g.organization_id, g.workspace_id, g.user_id
     for share of g, o, w, om, wm;
end;
$worker_scope_list$;

-- The SECURITY DEFINER owner must be the restricted NOLOGIN registry helper
-- role. It receives only the SELECT and row-lock privileges defined by the
-- principal-registry candidate; it must not be a superuser or BYPASSRLS role.
alter function private.happy_worker_list_authorized_tenant_scopes()
  owner to happy_worker_registry_owner;

revoke all on function private.happy_worker_list_authorized_tenant_scopes()
  from public, anon, authenticated, service_role;

commit;
