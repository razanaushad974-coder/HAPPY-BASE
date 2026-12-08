-- SUPERSEDED: the ordered migration 0024 creates the dedicated read-only owner,
-- exact RLS SELECT policies, and function ACLs. Do not apply this historical draft separately.
-- DESIGN-ONLY privilege candidate. Do not apply without the isolated-staging
-- authorization and a DBA review of the canonical membership tables and RLS.
--
-- This role is deliberately NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE,
-- NOINHERIT and NOBYPASSRLS. Do not add BYPASSRLS as a shortcut. If the
-- membership tables' RLS policies do not permit this narrow reader, stop and
-- design a reviewed owner/policy arrangement rather than broadening privilege.
--
-- The role can read only the four canonical tenant identity tables needed by
-- the SECURITY DEFINER discovery function. It cannot read tenant payloads,
-- execution records, secrets, or user data beyond membership identifiers.

do $role$
begin
  if not exists (
    select 1 from pg_catalog.pg_roles
    where rolname = 'happy_founder_tenant_discovery_owner'
  ) then
    create role happy_founder_tenant_discovery_owner
      nologin nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
  end if;
end;
$role$;

do $assert$
declare
  v_role record;
begin
  select rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolbypassrls
    into v_role
    from pg_catalog.pg_roles
   where rolname = 'happy_founder_tenant_discovery_owner';

  if not found
     or v_role.rolcanlogin
     or v_role.rolsuper
     or v_role.rolcreatedb
     or v_role.rolcreaterole
     or v_role.rolinherit
     or v_role.rolbypassrls then
    raise exception 'FOUNDER_DISCOVERY_OWNER_ROLE_PRIVILEGES_INVALID';
  end if;
end;
$assert$;

grant usage on schema private, auth to happy_founder_tenant_discovery_owner;
grant select on table
  private.organizations,
  private.workspaces,
  private.organization_memberships,
  private.workspace_memberships
to happy_founder_tenant_discovery_owner;
grant execute on function auth.uid() to happy_founder_tenant_discovery_owner;

-- The companion function candidate temporarily grants CREATE on public only
-- for ALTER FUNCTION OWNER, then revokes it immediately. No persistent CREATE
-- privilege is granted here.
