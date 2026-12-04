-- DESIGN-ONLY candidate. Do not apply to hosted Supabase without the
-- isolated-staging authorization and a reviewed function-owner privilege model.
--
-- Returns only the caller's active FOUNDER scopes. auth.uid() is the sole
-- principal source; no user ID is accepted from the client. The 101-row cap
-- lets the API fail closed rather than silently presenting a partial list.
--
-- Before granting authenticated execution, transfer ownership to a dedicated
-- NOLOGIN function owner with narrowly reviewed SELECT privileges on the
-- four private identity tables and EXECUTE on auth.uid(). Do not use
-- service_role as owner. Confirm the actual Supabase role/RLS model first.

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

revoke all on function public.list_authenticated_founder_tenants()
  from public, anon, service_role;
grant execute on function public.list_authenticated_founder_tenants()
  to authenticated;
