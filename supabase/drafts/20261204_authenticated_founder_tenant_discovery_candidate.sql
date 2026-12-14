-- SUPERSEDED: use ordered migration 0024 and its matching candidate. Do not apply this historical founder-discovery draft separately.
-- DESIGN-ONLY candidate. Do not apply to hosted Supabase without the
-- isolated-staging authorization and a reviewed function-owner privilege model.
--
-- Returns only the caller's active FOUNDER scopes. auth.uid() is the sole
-- principal source; no user ID is accepted from the client. The 101-row cap
-- lets the API fail closed rather than silently presenting a partial list.
--
-- Provision happy_founder_tenant_discovery_owner as a dedicated NOLOGIN role
-- first. Grant it only USAGE on private/auth, SELECT on the four identity
-- tables, and EXECUTE on auth.uid(). Do not grant BYPASSRLS: if the existing
-- private-table RLS policies do not permit this owner to read the exact rows,
-- stop and review the policies instead. Do not use service_role, a superuser,
-- or an application LOGIN as owner. The ALTER OWNER below makes
-- this script fail before API grants if the dedicated role is absent.

create or replace function public.list_authenticated_founder_tenants()
returns table (
  organization_id uuid,
  workspace_id uuid,
  organization_role text,
  workspace_role text
)
language sql
security definer
set search_path = pg_catalog
as $function$
  select
    o.organization_id,
    w.workspace_id,
    om.role,
    wm.role
  from private.organizations o
  join private.workspaces w
    on w.organization_id = o.organization_id
  join private.organization_memberships om
    on om.organization_id = o.organization_id
   and om.user_id = auth.uid()
   and om.status = 'ACTIVE'
   and upper(btrim(om.role)) = 'FOUNDER'
  join private.workspace_memberships wm
    on wm.organization_id = o.organization_id
   and wm.workspace_id = w.workspace_id
   and wm.user_id = auth.uid()
   and wm.status = 'ACTIVE'
  where auth.uid() is not null
    and o.status = 'ACTIVE'
    and w.status = 'ACTIVE'
    and length(btrim(wm.role)) > 0
  order by o.organization_id, w.workspace_id
  limit 101;
$function$;

grant create on schema public to happy_founder_tenant_discovery_owner;
alter function public.list_authenticated_founder_tenants()
  owner to happy_founder_tenant_discovery_owner;
revoke create on schema public from happy_founder_tenant_discovery_owner;

revoke all on function public.list_authenticated_founder_tenants()
  from public, anon, service_role;
grant execute on function public.list_authenticated_founder_tenants()
  to authenticated;
