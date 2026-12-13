-- HAPPY worker PERSIST capability and tenant-scope discovery.
-- Additive migration 0023. PERSIST is infrastructure-only and is deliberately
-- excluded from happy_worker_execution_capability_allowed().
-- Apply only after disposable PostgreSQL 17 integration passes.

BEGIN;

create or replace function private.happy_worker_capabilities_valid(p_capabilities text[])
returns boolean
language sql
immutable
set search_path = pg_catalog
as $capability_check$
  select p_capabilities is not null
     and cardinality(p_capabilities) > 0
     and array_position(p_capabilities, null) is null
     and p_capabilities <@ array['CODE','FILE','API','BROWSER','SHELL','DATABASE','AI','DEPLOYMENT','PUBLISH','AUTOMATION','DEPLOY','CONTROL','VERIFY','PERSIST']::text[]
     and cardinality(p_capabilities) = (
       select count(distinct capability)::integer
         from unnest(p_capabilities) as capability
     );
$capability_check$;

create or replace function private.happy_require_worker_principal(
  p_required_capability text
)
returns table (
  worker_principal_id uuid,
  issuer text,
  subject text,
  audience text,
  environment text,
  capabilities text[]
)
language plpgsql
security definer
set search_path = pg_catalog
as $worker_identity$
declare
  v_login_role text := session_user::text;
  v_role record;
begin
  if p_required_capability is null
     or p_required_capability not in ('CODE','FILE','API','BROWSER','SHELL','DATABASE','AI','DEPLOYMENT','PUBLISH','AUTOMATION','DEPLOY','CONTROL','VERIFY','PERSIST') then
    raise exception 'INVALID_WORKER_CAPABILITY' using errcode = '22023';
  end if;

  select r.rolcanlogin, r.rolsuper, r.rolcreaterole, r.rolcreatedb,
         r.rolreplication, r.rolbypassrls
    into v_role
    from pg_catalog.pg_roles r
   where r.rolname = v_login_role;

  if not found
     or v_role.rolcanlogin is distinct from true
     or v_role.rolsuper is distinct from false
     or v_role.rolcreaterole is distinct from false
     or v_role.rolcreatedb is distinct from false
     or v_role.rolreplication is distinct from false
     or v_role.rolbypassrls is distinct from false then
    raise exception 'WORKER_DATABASE_LOGIN_ROLE_NOT_ALLOWED' using errcode = '42501';
  end if;

  return query
    select p.worker_principal_id, p.issuer, p.subject, p.audience,
           p.environment, p.capabilities
      from private.happy_worker_principal_registry p
     where p.db_login_role = v_login_role
       and p.enabled = true
       and p.activated_at is not null
       and p.revoked_at is null
       and p.capabilities @> array[p_required_capability]::text[]
     for share;

  if not found then
    raise exception 'WORKER_PRINCIPAL_NOT_REGISTERED_OR_CAPABILITY_DENIED'
      using errcode = '42501';
  end if;
end;
$worker_identity$;

-- SECURITY DEFINER identity verifier is callable only by reviewed function
-- owners. Re-creating this function resets PostgreSQL's default PUBLIC EXECUTE,
-- so revoke it here as part of the same migration that defines the function.
revoke all on function private.happy_require_worker_principal(text)
  from public, anon, authenticated, service_role, happy_worker_dispatch;
grant execute on function private.happy_require_worker_principal(text)
  to happy_worker_scheduler_rpc_owner;

create or replace function private.happy_require_worker_tenant_scope(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_required_capability text
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog
as $worker_scope$
declare
  v_principal_id uuid;
  v_user_id uuid;
  v_found boolean;
begin
  if p_worker_principal_id is null
     or p_organization_id is null
     or p_workspace_id is null
     or p_user_id is null
     or p_required_capability is null
     or p_required_capability not in ('CODE','FILE','API','BROWSER','SHELL','DATABASE','AI','DEPLOYMENT','PUBLISH','AUTOMATION','DEPLOY','CONTROL','VERIFY','PERSIST') then
    raise exception 'INVALID_WORKER_TENANT_SCOPE' using errcode = '22023';
  end if;

  select principal.worker_principal_id into v_principal_id
    from private.happy_require_worker_principal(p_required_capability) principal
   where principal.worker_principal_id = p_worker_principal_id;
  if not found then
    raise exception 'WORKER_PRINCIPAL_SCOPE_MISMATCH' using errcode = '42501';
  end if;

  -- The principal helper above locks the exact session_user-mapped registry
  -- row with FOR SHARE. Continue in a fixed order for the tenant grant and
  -- canonical organization/workspace membership rows.
  select g.user_id into v_user_id
    from private.happy_worker_tenant_grants g
   where g.worker_principal_id = v_principal_id
     and g.organization_id = p_organization_id
     and g.workspace_id = p_workspace_id
     and g.user_id = p_user_id
     and g.enabled = true
     and g.capabilities @> array[p_required_capability]::text[]
   for share;
  if not found then
    raise exception 'WORKER_TENANT_GRANT_DENIED' using errcode = '42501';
  end if;

  select true into v_found
    from private.organizations o
   where o.organization_id = p_organization_id
     and o.status = 'ACTIVE'
   for share;
  if not found then
    raise exception 'WORKER_TENANT_SCOPE_INACTIVE' using errcode = '42501';
  end if;

  select true into v_found
    from private.workspaces w
   where w.organization_id = p_organization_id
     and w.workspace_id = p_workspace_id
     and w.status = 'ACTIVE'
   for share;
  if not found then
    raise exception 'WORKER_TENANT_SCOPE_INACTIVE' using errcode = '42501';
  end if;

  select true into v_found
    from private.organization_memberships om
   where om.organization_id = p_organization_id
     and om.user_id = v_user_id
     and om.status = 'ACTIVE'
   for share;
  if not found then
    raise exception 'WORKER_TENANT_MEMBERSHIP_REVOKED' using errcode = '42501';
  end if;

  select true into v_found
    from private.workspace_memberships wm
   where wm.organization_id = p_organization_id
     and wm.workspace_id = p_workspace_id
     and wm.user_id = v_user_id
     and wm.status = 'ACTIVE'
   for share;
  if not found then
    raise exception 'WORKER_TENANT_MEMBERSHIP_REVOKED' using errcode = '42501';
  end if;

  return v_user_id;
end;
$worker_scope$;

DO $role$
DECLARE v_role pg_catalog.pg_roles%rowtype;
BEGIN
  SELECT * INTO v_role FROM pg_catalog.pg_roles
   WHERE rolname = 'happy_worker_tenant_persistence_rpc_owner';
  IF NOT FOUND THEN
    CREATE ROLE happy_worker_tenant_persistence_rpc_owner
      NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOREPLICATION NOBYPASSRLS;
  ELSIF v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolcreaterole
     OR v_role.rolcreatedb OR v_role.rolreplication OR v_role.rolbypassrls
     OR v_role.rolinherit THEN
    RAISE EXCEPTION 'Existing worker tenant-persistence owner has unsafe attributes';
  END IF;
END
$role$;

-- Hosted Supabase postgres is the trusted migration executor. Never grant this
-- owner role to an API role, scheduler role, or worker LOGIN.
GRANT happy_worker_tenant_persistence_rpc_owner TO postgres;

GRANT USAGE ON SCHEMA private, public TO happy_worker_tenant_persistence_rpc_owner;

-- The scope-policy helper is owned by happy_worker_registry_owner. The
-- persistence function owner must be allowed to invoke it from each SECURITY
-- DEFINER CRUD RPC; the helper itself still derives identity from session_user.
GRANT EXECUTE ON FUNCTION private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)
  TO happy_worker_tenant_persistence_rpc_owner;


-- Row-level scope predicate is independently re-evaluated by PostgreSQL.
DROP POLICY IF EXISTS happy_worker_tenant_persistence_select
  ON public.happy_tenant_records;
CREATE POLICY happy_worker_tenant_persistence_select
  ON public.happy_tenant_records
  FOR SELECT TO happy_worker_tenant_persistence_rpc_owner
  USING (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'PERSIST'
    )
  );

DROP POLICY IF EXISTS happy_worker_tenant_persistence_insert
  ON public.happy_tenant_records;
CREATE POLICY happy_worker_tenant_persistence_insert
  ON public.happy_tenant_records
  FOR INSERT TO happy_worker_tenant_persistence_rpc_owner
  WITH CHECK (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'PERSIST'
    )
    AND version = 1
    AND jsonb_typeof(data) = 'object'
  );

DROP POLICY IF EXISTS happy_worker_tenant_persistence_update
  ON public.happy_tenant_records;
CREATE POLICY happy_worker_tenant_persistence_update
  ON public.happy_tenant_records
  FOR UPDATE TO happy_worker_tenant_persistence_rpc_owner
  USING (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'PERSIST'
    )
  )
  WITH CHECK (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'PERSIST'
    )
    AND jsonb_typeof(data) = 'object'
  );

DROP POLICY IF EXISTS happy_worker_tenant_persistence_delete
  ON public.happy_tenant_records;
CREATE POLICY happy_worker_tenant_persistence_delete
  ON public.happy_tenant_records
  FOR DELETE TO happy_worker_tenant_persistence_rpc_owner
  USING (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'PERSIST'
    )
  );

-- Only the columns needed by these five functions are writable. Tenant keys
-- and record identity are immutable after create.
GRANT SELECT ON public.happy_tenant_records
  TO happy_worker_tenant_persistence_rpc_owner;
GRANT INSERT (
  organization_id, workspace_id, user_id, entity_type, record_id, version, data
) ON public.happy_tenant_records
  TO happy_worker_tenant_persistence_rpc_owner;
GRANT UPDATE (data, version, updated_at)
  ON public.happy_tenant_records
  TO happy_worker_tenant_persistence_rpc_owner;
GRANT DELETE ON public.happy_tenant_records
  TO happy_worker_tenant_persistence_rpc_owner;

CREATE OR REPLACE FUNCTION private.happy_worker_get_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_entity_type text,
  p_record_id text
)
RETURNS public.happy_tenant_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $worker_get$
DECLARE v_record public.happy_tenant_records%rowtype;
BEGIN
  IF p_entity_type IS NULL OR p_entity_type NOT IN (
    'USER','WORKSPACE','PROJECT','COMMAND','MISSION','TASK','EXECUTION',
    'VERIFICATION','VERIFICATION_REQUEST','EVIDENCE','MEMORY','APPROVAL','AUDIT_EVENT'
  ) OR p_record_id IS NULL OR length(btrim(p_record_id)) = 0 THEN
    RAISE EXCEPTION 'INVALID_RECORD_INPUT' USING ERRCODE = '22023';
  END IF;

  IF NOT private.happy_worker_tenant_scope_policy(
    p_organization_id, p_workspace_id, p_user_id, 'PERSIST'
  ) THEN
    RAISE EXCEPTION 'WORKER_TENANT_SCOPE_DENIED' USING ERRCODE = '42501';
  END IF;

  SELECT r.* INTO v_record
    FROM public.happy_tenant_records AS r
   WHERE r.organization_id = p_organization_id
     AND r.workspace_id = p_workspace_id
     AND r.user_id = p_user_id
     AND r.entity_type = p_entity_type
     AND r.record_id = p_record_id;

  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN v_record;
END
$worker_get$;

CREATE OR REPLACE FUNCTION private.happy_worker_list_tenant_records(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_entity_type text,
  p_limit integer
)
RETURNS SETOF public.happy_tenant_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $worker_list$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'INVALID_RECORD_LIMIT' USING ERRCODE = '22023';
  END IF;
  IF p_entity_type IS NOT NULL AND p_entity_type NOT IN (
    'USER','WORKSPACE','PROJECT','COMMAND','MISSION','TASK','EXECUTION',
    'VERIFICATION','VERIFICATION_REQUEST','EVIDENCE','MEMORY','APPROVAL','AUDIT_EVENT'
  ) THEN
    RAISE EXCEPTION 'INVALID_ENTITY_TYPE' USING ERRCODE = '22023';
  END IF;
  IF NOT private.happy_worker_tenant_scope_policy(
    p_organization_id, p_workspace_id, p_user_id, 'PERSIST'
  ) THEN
    RAISE EXCEPTION 'WORKER_TENANT_SCOPE_DENIED' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
    SELECT r.*
      FROM public.happy_tenant_records AS r
     WHERE r.organization_id = p_organization_id
       AND r.workspace_id = p_workspace_id
       AND r.user_id = p_user_id
       AND (p_entity_type IS NULL OR r.entity_type = p_entity_type)
     ORDER BY r.updated_at DESC, r.record_id ASC
     LIMIT p_limit;
END
$worker_list$;

CREATE OR REPLACE FUNCTION private.happy_worker_create_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_entity_type text,
  p_record_id text,
  p_data jsonb
)
RETURNS public.happy_tenant_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $worker_create$
DECLARE v_record public.happy_tenant_records%rowtype;
BEGIN
  IF p_entity_type IS NULL OR p_entity_type NOT IN (
    'USER','WORKSPACE','PROJECT','COMMAND','MISSION','TASK','EXECUTION',
    'VERIFICATION','VERIFICATION_REQUEST','EVIDENCE','MEMORY','APPROVAL','AUDIT_EVENT'
  ) OR p_record_id IS NULL OR length(btrim(p_record_id)) = 0
    OR p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_RECORD_INPUT' USING ERRCODE = '22023';
  END IF;
  IF p_entity_type IN ('VERIFICATION','VERIFICATION_REQUEST','EVIDENCE') THEN
    RAISE EXCEPTION 'TRUSTED_VERIFICATION_WRITE_REQUIRED'
      USING ERRCODE = '42501';
  END IF;
  IF NOT private.happy_worker_tenant_scope_policy(
    p_organization_id, p_workspace_id, p_user_id, 'PERSIST'
  ) THEN
    RAISE EXCEPTION 'WORKER_TENANT_SCOPE_DENIED' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.happy_tenant_records (
    organization_id, workspace_id, user_id, entity_type, record_id, version, data
  ) VALUES (
    p_organization_id, p_workspace_id, p_user_id, p_entity_type, p_record_id, 1, p_data
  ) RETURNING * INTO v_record;
  RETURN v_record;
END
$worker_create$;

CREATE OR REPLACE FUNCTION private.happy_worker_update_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_entity_type text,
  p_record_id text,
  p_expected_version bigint,
  p_data jsonb
)
RETURNS public.happy_tenant_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $worker_update$
DECLARE
  v_record public.happy_tenant_records%rowtype;
  v_exists boolean;
BEGIN
  IF p_entity_type IS NULL OR p_entity_type NOT IN (
    'USER','WORKSPACE','PROJECT','COMMAND','MISSION','TASK','EXECUTION',
    'VERIFICATION','VERIFICATION_REQUEST','EVIDENCE','MEMORY','APPROVAL','AUDIT_EVENT'
  ) OR p_record_id IS NULL OR length(btrim(p_record_id)) = 0
    OR p_expected_version IS NULL OR p_expected_version < 1
    OR p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_RECORD_INPUT' USING ERRCODE = '22023';
  END IF;
  IF p_entity_type IN ('VERIFICATION','VERIFICATION_REQUEST','EVIDENCE') THEN
    RAISE EXCEPTION 'IMMUTABLE_VERIFICATION_RECORD' USING ERRCODE = '42501';
  END IF;
  IF NOT private.happy_worker_tenant_scope_policy(
    p_organization_id, p_workspace_id, p_user_id, 'PERSIST'
  ) THEN
    RAISE EXCEPTION 'WORKER_TENANT_SCOPE_DENIED' USING ERRCODE = '42501';
  END IF;

  UPDATE public.happy_tenant_records AS r
     SET data = p_data,
         version = r.version + 1,
         updated_at = clock_timestamp()
   WHERE r.organization_id = p_organization_id
     AND r.workspace_id = p_workspace_id
     AND r.user_id = p_user_id
     AND r.entity_type = p_entity_type
     AND r.record_id = p_record_id
     AND r.version = p_expected_version
   RETURNING r.* INTO v_record;

  IF FOUND THEN RETURN v_record; END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.happy_tenant_records AS r
     WHERE r.organization_id = p_organization_id
       AND r.workspace_id = p_workspace_id
       AND r.user_id = p_user_id
       AND r.entity_type = p_entity_type
       AND r.record_id = p_record_id
  ) INTO v_exists;

  IF v_exists THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;
  RAISE EXCEPTION 'RECORD_NOT_FOUND' USING ERRCODE = 'P0002';
END
$worker_update$;

CREATE OR REPLACE FUNCTION private.happy_worker_delete_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_entity_type text,
  p_record_id text,
  p_expected_version bigint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $worker_delete$
DECLARE
  v_deleted boolean;
  v_exists boolean;
BEGIN
  IF p_entity_type IS NULL OR p_entity_type NOT IN (
    'USER','WORKSPACE','PROJECT','COMMAND','MISSION','TASK','EXECUTION',
    'VERIFICATION','VERIFICATION_REQUEST','EVIDENCE','MEMORY','APPROVAL','AUDIT_EVENT'
  ) OR p_record_id IS NULL OR length(btrim(p_record_id)) = 0
    OR p_expected_version IS NULL OR p_expected_version < 1 THEN
    RAISE EXCEPTION 'INVALID_RECORD_INPUT' USING ERRCODE = '22023';
  END IF;
  IF p_entity_type IN ('VERIFICATION','VERIFICATION_REQUEST','EVIDENCE') THEN
    RAISE EXCEPTION 'IMMUTABLE_VERIFICATION_RECORD' USING ERRCODE = '42501';
  END IF;
  IF NOT private.happy_worker_tenant_scope_policy(
    p_organization_id, p_workspace_id, p_user_id, 'PERSIST'
  ) THEN
    RAISE EXCEPTION 'WORKER_TENANT_SCOPE_DENIED' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.happy_tenant_records AS r
   WHERE r.organization_id = p_organization_id
     AND r.workspace_id = p_workspace_id
     AND r.user_id = p_user_id
     AND r.entity_type = p_entity_type
     AND r.record_id = p_record_id
     AND r.version = p_expected_version
  RETURNING true INTO v_deleted;

  IF FOUND THEN RETURN true; END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.happy_tenant_records AS r
     WHERE r.organization_id = p_organization_id
       AND r.workspace_id = p_workspace_id
       AND r.user_id = p_user_id
       AND r.entity_type = p_entity_type
       AND r.record_id = p_record_id
  ) INTO v_exists;

  IF v_exists THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
  END IF;
  RETURN false;
END
$worker_delete$;

-- Remove default PUBLIC/API execution before transferring ownership.
REVOKE ALL ON FUNCTION private.happy_worker_get_tenant_record(uuid,uuid,uuid,text,text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.happy_worker_list_tenant_records(uuid,uuid,uuid,text,integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.happy_worker_create_tenant_record(uuid,uuid,uuid,text,text,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.happy_worker_update_tenant_record(uuid,uuid,uuid,text,text,bigint,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.happy_worker_delete_tenant_record(uuid,uuid,uuid,text,text,bigint)
  FROM PUBLIC, anon, authenticated, service_role;

-- Temporary CREATE is solely for ownership transfer; it is removed immediately.
GRANT CREATE ON SCHEMA private TO happy_worker_tenant_persistence_rpc_owner;
ALTER FUNCTION private.happy_worker_get_tenant_record(uuid,uuid,uuid,text,text)
  OWNER TO happy_worker_tenant_persistence_rpc_owner;
ALTER FUNCTION private.happy_worker_list_tenant_records(uuid,uuid,uuid,text,integer)
  OWNER TO happy_worker_tenant_persistence_rpc_owner;
ALTER FUNCTION private.happy_worker_create_tenant_record(uuid,uuid,uuid,text,text,jsonb)
  OWNER TO happy_worker_tenant_persistence_rpc_owner;
ALTER FUNCTION private.happy_worker_update_tenant_record(uuid,uuid,uuid,text,text,bigint,jsonb)
  OWNER TO happy_worker_tenant_persistence_rpc_owner;
ALTER FUNCTION private.happy_worker_delete_tenant_record(uuid,uuid,uuid,text,text,bigint)
  OWNER TO happy_worker_tenant_persistence_rpc_owner;
REVOKE CREATE ON SCHEMA private FROM happy_worker_tenant_persistence_rpc_owner;

-- Explicitly assert the owner is not a login/bypass role, the worker LOGIN has
-- no direct record-table access, and no worker/API role is a member of the owner.
DO $assert$
DECLARE
  v_role pg_catalog.pg_roles%rowtype;
  v_worker_has_direct_table_access boolean := false;
BEGIN
  SELECT * INTO v_role FROM pg_catalog.pg_roles
   WHERE rolname = 'happy_worker_tenant_persistence_rpc_owner';
  IF NOT FOUND OR v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolcreaterole
     OR v_role.rolcreatedb OR v_role.rolreplication OR v_role.rolbypassrls
     OR v_role.rolinherit THEN
    RAISE EXCEPTION 'Worker tenant-persistence owner attributes are unsafe';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles granted ON granted.oid = m.roleid
      JOIN pg_catalog.pg_roles member ON member.oid = m.member
     WHERE granted.rolname = 'happy_worker_tenant_persistence_rpc_owner'
       AND (member.rolname IN ('anon','authenticated','service_role','authenticator')
         OR member.rolname LIKE 'happy_worker_%')
  ) THEN
    RAISE EXCEPTION 'API or worker LOGIN is a member of tenant-persistence owner';
  END IF;

  -- The disposable worker LOGIN is intentionally provisioned by the test
  -- fixture, not by this candidate. Avoid resolving its name unless it exists.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'happy_worker_dispatch'
  ) THEN
    SELECT
      has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','SELECT')
      OR has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','INSERT')
      OR has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','UPDATE')
      OR has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','DELETE')
      INTO v_worker_has_direct_table_access;
  END IF;

  IF v_worker_has_direct_table_access THEN
    RAISE EXCEPTION 'Worker LOGIN has direct tenant-record table privileges';
  END IF;
END
$assert$;

COMMIT;

-- Activation is intentionally separate. After this candidate passes local
-- integration and a dedicated LOGIN has been independently verified, grant
-- EXECUTE on exactly these five signatures to that LOGIN. Do not grant schema
-- USAGE to API roles, do not grant owner-role membership, and do not grant
-- direct table privileges to the worker LOGIN.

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
GRANT CREATE ON SCHEMA private TO happy_worker_registry_owner;
ALTER FUNCTION private.happy_worker_list_authorized_tenant_scopes() OWNER TO happy_worker_registry_owner;
REVOKE CREATE ON SCHEMA private FROM happy_worker_registry_owner;

revoke all on function private.happy_worker_list_authorized_tenant_scopes()
  from public, anon, authenticated, service_role;



COMMIT;
