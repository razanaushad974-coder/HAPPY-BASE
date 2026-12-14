-- HAPPY worker tenant-scope discovery RPC EXECUTE grant candidate.
-- Apply only after the scope-list candidate and dedicated worker LOGIN roles
-- have been provisioned and reviewed in an isolated staging database.
-- Grants only the read-only tenant-scope discovery RPC to active CONTROL
-- worker logins. No API, service-role, or general table access is granted.

do $worker_scope_list_grants$
declare
  v_login_role text;
  v_capabilities text[];
begin
  for v_login_role, v_capabilities in
    select p.db_login_role, p.capabilities
      from private.happy_worker_principal_registry p
      join pg_catalog.pg_roles r on r.rolname = p.db_login_role
     where r.rolcanlogin = true
       and r.rolsuper = false
       and r.rolcreaterole = false
       and r.rolcreatedb = false
       and r.rolreplication = false
       and r.rolbypassrls = false
       and p.enabled = true
       and p.activated_at is not null
       and p.revoked_at is null
       and p.capabilities @> array['CONTROL']::text[]
  loop
    execute format('grant usage on schema private to %I', v_login_role);
    execute format(
      'grant execute on function private.happy_worker_list_authorized_tenant_scopes() to %I',
      v_login_role
    );
  end loop;
end;
$worker_scope_list_grants$;

-- Verify in isolated staging:
-- * CONTROL role lists only its active, CONTROL-enabled tenant grants.
-- * disabled grants, revoked memberships, inactive orgs/workspaces disappear.
-- * VERIFY-only, anon, authenticated, service_role, and PUBLIC cannot execute.
-- * each later scheduler RPC independently revalidates the tenant scope.

