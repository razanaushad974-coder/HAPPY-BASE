-- HAPPY authenticated tenant bootstrap candidate. Mirrored by ordered migration 0024.
-- Local PostgreSQL 17/JWT integration must pass before hosted staging apply.
-- This migration creates no tenant rows; the user must explicitly submit the bootstrap form.

-- HAPPY authenticated first-tenant bootstrap and founder scope discovery.
-- Creates no tenant rows at migration time. A signed-in user explicitly invokes
-- public.happy_bootstrap_first_tenant() to create their own first org/workspace.
-- Function owners are NOLOGIN/NOBYPASSRLS and receive only SELECT/INSERT.

BEGIN;

ALTER TABLE private.organizations
  ADD COLUMN IF NOT EXISTS display_name text NOT NULL DEFAULT 'My organization';
ALTER TABLE private.workspaces
  ADD COLUMN IF NOT EXISTS display_name text NOT NULL DEFAULT 'Main workspace';

DO $display_name_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid='private.organizations'::regclass
       AND conname='organizations_display_name_check'
  ) THEN
    ALTER TABLE private.organizations
      ADD CONSTRAINT organizations_display_name_check
      CHECK (char_length(btrim(display_name)) BETWEEN 2 AND 120);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid='private.workspaces'::regclass
       AND conname='workspaces_display_name_check'
  ) THEN
    ALTER TABLE private.workspaces
      ADD CONSTRAINT workspaces_display_name_check
      CHECK (char_length(btrim(display_name)) BETWEEN 2 AND 120);
  END IF;
END
$display_name_constraints$;

DO $role$
DECLARE v_role pg_catalog.pg_roles%rowtype;
BEGIN
  SELECT * INTO v_role
    FROM pg_catalog.pg_roles
   WHERE rolname='happy_tenant_bootstrap_owner';
  IF NOT FOUND THEN
    CREATE ROLE happy_tenant_bootstrap_owner
      NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOREPLICATION NOBYPASSRLS;
  ELSIF v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolcreaterole
     OR v_role.rolcreatedb OR v_role.rolreplication
     OR v_role.rolbypassrls OR v_role.rolinherit THEN
    RAISE EXCEPTION 'Existing happy_tenant_bootstrap_owner has unsafe attributes';
  END IF;
END
$role$;

GRANT happy_tenant_bootstrap_owner TO postgres;

DO $discovery_role$
DECLARE v_role pg_catalog.pg_roles%rowtype;
BEGIN
  SELECT * INTO v_role FROM pg_catalog.pg_roles
   WHERE rolname='happy_founder_tenant_discovery_owner';
  IF NOT FOUND THEN
    CREATE ROLE happy_founder_tenant_discovery_owner
      NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOREPLICATION NOBYPASSRLS;
  ELSIF v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolcreaterole
     OR v_role.rolcreatedb OR v_role.rolreplication
     OR v_role.rolbypassrls OR v_role.rolinherit THEN
    RAISE EXCEPTION 'Existing happy_founder_tenant_discovery_owner has unsafe attributes';
  END IF;
END
$discovery_role$;

GRANT happy_founder_tenant_discovery_owner TO postgres;
GRANT USAGE ON SCHEMA private, public TO happy_founder_tenant_discovery_owner;
GRANT SELECT ON
  private.organizations,
  private.workspaces,
  private.organization_memberships,
  private.workspace_memberships
TO happy_founder_tenant_discovery_owner;
GRANT EXECUTE ON FUNCTION private.happy_current_authenticated_user_id()
  TO happy_founder_tenant_discovery_owner;

DO $discovery_policies$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'organizations','workspaces','organization_memberships','workspace_memberships'
  ] LOOP
    EXECUTE format(
      'DROP POLICY IF EXISTS happy_founder_tenant_discovery_owner_select ON private.%I', t
    );
    EXECUTE format(
      'CREATE POLICY happy_founder_tenant_discovery_owner_select ON private.%I FOR SELECT TO happy_founder_tenant_discovery_owner USING (true)', t
    );
  END LOOP;
END
$discovery_policies$;
GRANT USAGE ON SCHEMA private, public TO happy_tenant_bootstrap_owner;
GRANT EXECUTE ON FUNCTION private.happy_current_authenticated_user_id()
  TO happy_tenant_bootstrap_owner;

-- This owner is callable only through the two reviewed SECURITY DEFINER
-- functions. It cannot update/delete tenant identities or bypass RLS.
GRANT SELECT, INSERT ON
  private.organizations,
  private.workspaces,
  private.organization_memberships,
  private.workspace_memberships
TO happy_tenant_bootstrap_owner;

DO $policies$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'organizations','workspaces','organization_memberships','workspace_memberships'
  ] LOOP
    EXECUTE format(
      'DROP POLICY IF EXISTS happy_tenant_bootstrap_owner_select ON private.%I', t
    );
    EXECUTE format(
      'CREATE POLICY happy_tenant_bootstrap_owner_select ON private.%I FOR SELECT TO happy_tenant_bootstrap_owner USING (true)', t
    );
    EXECUTE format(
      'DROP POLICY IF EXISTS happy_tenant_bootstrap_owner_insert ON private.%I', t
    );
    EXECUTE format(
      'CREATE POLICY happy_tenant_bootstrap_owner_insert ON private.%I FOR INSERT TO happy_tenant_bootstrap_owner WITH CHECK (true)', t
    );
  END LOOP;
END
$policies$;

CREATE OR REPLACE FUNCTION public.happy_bootstrap_first_tenant(
  p_organization_name text,
  p_workspace_name text
)
RETURNS TABLE(
  organization_id uuid,
  workspace_id uuid,
  organization_role text,
  workspace_role text,
  organization_name text,
  workspace_name text,
  created boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
SET row_security = on
AS $happy_tenant_bootstrap$
DECLARE
  v_user_id uuid;
  v_organization_id uuid;
  v_workspace_id uuid;
  v_organization_role text;
  v_workspace_role text;
  v_organization_name text;
  v_workspace_name text;
BEGIN
  v_user_id := private.happy_current_authenticated_user_id();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED' USING ERRCODE='42501';
  END IF;

  -- Serialize first-tenant creation for the same authenticated user.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_user_id::text, 0)
  );

  -- Idempotent: if the user already has an active canonical scope, return it
  -- without creating another organization or workspace.
  SELECT o.organization_id, w.workspace_id, om.role, wm.role,
         o.display_name, w.display_name
    INTO v_organization_id, v_workspace_id, v_organization_role,
         v_workspace_role, v_organization_name, v_workspace_name
    FROM private.organization_memberships om
    JOIN private.organizations o
      ON o.organization_id=om.organization_id
    JOIN private.workspace_memberships wm
      ON wm.organization_id=om.organization_id
     AND wm.user_id=om.user_id
    JOIN private.workspaces w
      ON w.organization_id=wm.organization_id
     AND w.workspace_id=wm.workspace_id
   WHERE om.user_id=v_user_id
     AND om.status='ACTIVE'
     AND o.status='ACTIVE'
     AND wm.status='ACTIVE'
     AND w.status='ACTIVE'
   ORDER BY om.created_at, wm.created_at, w.workspace_id
   LIMIT 1;

  IF FOUND THEN
    RETURN QUERY SELECT v_organization_id, v_workspace_id,
      v_organization_role, v_workspace_role,
      v_organization_name, v_workspace_name, false;
    RETURN;
  END IF;

  -- A revoked/suspended/incomplete prior membership is not a license to
  -- create a fresh tenant and bypass the organization's access decision.
  IF EXISTS (
    SELECT 1 FROM private.organization_memberships om
     WHERE om.user_id=v_user_id
  ) OR EXISTS (
    SELECT 1 FROM private.workspace_memberships wm
     WHERE wm.user_id=v_user_id
  ) THEN
    RAISE EXCEPTION 'TENANT_BOOTSTRAP_NOT_ALLOWED'
      USING ERRCODE='42501';
  END IF;

  IF p_organization_name IS NULL
     OR char_length(btrim(p_organization_name)) NOT BETWEEN 2 AND 120
     OR p_organization_name ~ '[[:cntrl:]]'
     OR p_workspace_name IS NULL
     OR char_length(btrim(p_workspace_name)) NOT BETWEEN 2 AND 120
     OR p_workspace_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'TENANT_BOOTSTRAP_NAME_INVALID'
      USING ERRCODE='22023';
  END IF;

  v_organization_name := btrim(p_organization_name);
  v_workspace_name := btrim(p_workspace_name);

  INSERT INTO private.organizations(display_name)
  VALUES (v_organization_name)
  RETURNING organization_id INTO v_organization_id;

  INSERT INTO private.workspaces(organization_id, display_name)
  VALUES (v_organization_id, v_workspace_name)
  RETURNING workspace_id INTO v_workspace_id;

  INSERT INTO private.organization_memberships(
    organization_id, user_id, status, role
  ) VALUES (v_organization_id, v_user_id, 'ACTIVE', 'FOUNDER');

  INSERT INTO private.workspace_memberships(
    organization_id, workspace_id, user_id, status, role
  ) VALUES (v_organization_id, v_workspace_id, v_user_id, 'ACTIVE', 'OWNER');

  RETURN QUERY SELECT v_organization_id, v_workspace_id,
    'FOUNDER'::text, 'OWNER'::text,
    v_organization_name, v_workspace_name, true;
END
$happy_tenant_bootstrap$;

CREATE OR REPLACE FUNCTION public.list_authenticated_founder_tenants()
RETURNS TABLE(
  organization_id uuid,
  workspace_id uuid,
  organization_role text,
  workspace_role text,
  organization_name text,
  workspace_name text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
SET row_security = on
AS $happy_founder_tenants$
  SELECT o.organization_id, w.workspace_id, om.role, wm.role,
         o.display_name, w.display_name
    FROM private.organization_memberships om
    JOIN private.organizations o
      ON o.organization_id=om.organization_id
    JOIN private.workspace_memberships wm
      ON wm.organization_id=om.organization_id
     AND wm.user_id=om.user_id
    JOIN private.workspaces w
      ON w.organization_id=wm.organization_id
     AND w.workspace_id=wm.workspace_id
   WHERE om.user_id=private.happy_current_authenticated_user_id()
     AND om.role='FOUNDER'
     AND om.status='ACTIVE'
     AND o.status='ACTIVE'
     AND wm.status='ACTIVE'
     AND w.status='ACTIVE'
   ORDER BY om.created_at, wm.created_at, w.workspace_id
   LIMIT 101;
$happy_founder_tenants$;

-- Transfer ownership through temporary CREATE privileges, then remove them.
GRANT CREATE ON SCHEMA public TO happy_tenant_bootstrap_owner;
ALTER FUNCTION public.happy_bootstrap_first_tenant(text,text)
  OWNER TO happy_tenant_bootstrap_owner;
REVOKE CREATE ON SCHEMA public FROM happy_tenant_bootstrap_owner;

GRANT CREATE ON SCHEMA public TO happy_founder_tenant_discovery_owner;
ALTER FUNCTION public.list_authenticated_founder_tenants()
  OWNER TO happy_founder_tenant_discovery_owner;
REVOKE CREATE ON SCHEMA public FROM happy_founder_tenant_discovery_owner;

REVOKE ALL ON FUNCTION public.happy_bootstrap_first_tenant(text,text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.happy_bootstrap_first_tenant(text,text)
  TO authenticated;

REVOKE ALL ON FUNCTION public.list_authenticated_founder_tenants()
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.list_authenticated_founder_tenants()
  TO authenticated;

COMMENT ON FUNCTION public.happy_bootstrap_first_tenant(text,text) IS
  'Authenticated, auth.uid-bound idempotent first organization/workspace bootstrap. Never accepts caller tenant/user IDs.';
COMMENT ON FUNCTION public.list_authenticated_founder_tenants() IS
  'Returns only the current auth.uid user active FOUNDER organization/workspace memberships.';

DO $assert$
DECLARE v_owner text; v_config text[]; v_login boolean; v_bypass boolean; v_super boolean; v_createdb boolean; v_createrole boolean; v_repl boolean; v_inherit boolean;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(p.proowner), p.proconfig
    INTO v_owner, v_config
    FROM pg_catalog.pg_proc p
   WHERE p.oid='public.happy_bootstrap_first_tenant(text,text)'::regprocedure;
  IF v_owner IS DISTINCT FROM 'happy_tenant_bootstrap_owner'
     OR NOT ('search_path=pg_catalog' = ANY(coalesce(v_config, ARRAY[]::text[])))
     OR NOT ('row_security=on' = ANY(coalesce(v_config, ARRAY[]::text[])))
     OR NOT (SELECT prosecdef FROM pg_catalog.pg_proc
              WHERE oid='public.happy_bootstrap_first_tenant(text,text)'::regprocedure) THEN
    RAISE EXCEPTION 'Tenant bootstrap function owner/security/search_path mismatch';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(p.proowner), p.proconfig
    INTO v_owner, v_config
    FROM pg_catalog.pg_proc p
   WHERE p.oid='public.list_authenticated_founder_tenants()'::regprocedure;
  IF v_owner IS DISTINCT FROM 'happy_founder_tenant_discovery_owner'
     OR NOT ('search_path=pg_catalog' = ANY(coalesce(v_config, ARRAY[]::text[])))
     OR NOT ('row_security=on' = ANY(coalesce(v_config, ARRAY[]::text[])))
     OR NOT (SELECT prosecdef FROM pg_catalog.pg_proc
              WHERE oid='public.list_authenticated_founder_tenants()'::regprocedure) THEN
    RAISE EXCEPTION 'Founder discovery function owner/security/search_path mismatch';
  END IF;

  SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolinherit
    INTO v_login, v_bypass, v_super, v_createdb, v_createrole, v_repl, v_inherit
    FROM pg_catalog.pg_roles WHERE rolname='happy_tenant_bootstrap_owner';
  IF v_login OR v_bypass OR v_super OR v_createdb OR v_createrole OR v_repl OR v_inherit THEN
    RAISE EXCEPTION 'Tenant bootstrap owner role has unsafe attributes';
  END IF;
  SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolinherit
    INTO v_login, v_bypass, v_super, v_createdb, v_createrole, v_repl, v_inherit
    FROM pg_catalog.pg_roles WHERE rolname='happy_founder_tenant_discovery_owner';
  IF v_login OR v_bypass OR v_super OR v_createdb OR v_createrole OR v_repl OR v_inherit THEN
    RAISE EXCEPTION 'Founder discovery owner role has unsafe attributes';
  END IF;

  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_auth_members
        WHERE roleid='happy_tenant_bootstrap_owner'::regrole
          AND member<>'postgres'::regrole
     ) OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_auth_members
        WHERE member='happy_tenant_bootstrap_owner'::regrole
          AND roleid<>'postgres'::regrole
     ) OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_auth_members
        WHERE roleid='happy_founder_tenant_discovery_owner'::regrole
          AND member<>'postgres'::regrole
     ) OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_auth_members
        WHERE member='happy_founder_tenant_discovery_owner'::regrole
          AND roleid<>'postgres'::regrole
     ) THEN
    RAISE EXCEPTION 'Tenant bootstrap/discovery owner role membership is not isolated';
  END IF;

  IF has_table_privilege('authenticated','private.organizations','SELECT')
     OR has_table_privilege('authenticated','private.organizations','INSERT')
     OR has_table_privilege('authenticated','private.workspaces','SELECT')
     OR has_table_privilege('authenticated','private.workspaces','INSERT')
     OR has_table_privilege('authenticated','private.organization_memberships','SELECT')
     OR has_table_privilege('authenticated','private.organization_memberships','INSERT')
     OR has_table_privilege('authenticated','private.workspace_memberships','SELECT')
     OR has_table_privilege('authenticated','private.workspace_memberships','INSERT')
     OR has_function_privilege('anon','public.happy_bootstrap_first_tenant(text,text)','EXECUTE')
     OR has_function_privilege('service_role','public.happy_bootstrap_first_tenant(text,text)','EXECUTE')
     OR has_function_privilege('anon','public.list_authenticated_founder_tenants()','EXECUTE')
     OR has_function_privilege('service_role','public.list_authenticated_founder_tenants()','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.happy_bootstrap_first_tenant(text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.list_authenticated_founder_tenants()','EXECUTE') THEN
    RAISE EXCEPTION 'Tenant bootstrap/founder discovery privilege boundary mismatch';
  END IF;

  IF has_table_privilege('happy_founder_tenant_discovery_owner','private.organizations','INSERT')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organizations','UPDATE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organizations','DELETE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspaces','INSERT')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspaces','UPDATE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspaces','DELETE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organization_memberships','INSERT')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organization_memberships','UPDATE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organization_memberships','DELETE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspace_memberships','INSERT')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspace_memberships','UPDATE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspace_memberships','DELETE') THEN
    RAISE EXCEPTION 'Founder discovery owner has mutation privileges';
  END IF;

  IF has_schema_privilege('happy_tenant_bootstrap_owner','private','CREATE')
     OR has_schema_privilege('happy_tenant_bootstrap_owner','public','CREATE')
     OR has_schema_privilege('happy_founder_tenant_discovery_owner','private','CREATE')
     OR has_schema_privilege('happy_founder_tenant_discovery_owner','public','CREATE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organizations','TRUNCATE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organizations','REFERENCES')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organizations','TRIGGER')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspaces','TRUNCATE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspaces','REFERENCES')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspaces','TRIGGER')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organization_memberships','TRUNCATE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organization_memberships','REFERENCES')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.organization_memberships','TRIGGER')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspace_memberships','TRUNCATE')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspace_memberships','REFERENCES')
     OR has_table_privilege('happy_founder_tenant_discovery_owner','private.workspace_memberships','TRIGGER')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.organizations','TRUNCATE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.organizations','REFERENCES')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.organizations','TRIGGER')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.workspaces','TRUNCATE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.workspaces','REFERENCES')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.workspaces','TRIGGER')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.organization_memberships','TRUNCATE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.organization_memberships','REFERENCES')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.organization_memberships','TRIGGER')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.workspace_memberships','TRUNCATE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.workspace_memberships','REFERENCES')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.workspace_memberships','TRIGGER') THEN
    RAISE EXCEPTION 'Tenant bootstrap/discovery owner has excessive schema or table privileges';
  END IF;

  IF has_table_privilege('happy_tenant_bootstrap_owner','private.organizations','UPDATE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.organizations','DELETE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.workspaces','UPDATE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.workspaces','DELETE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.organization_memberships','UPDATE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.organization_memberships','DELETE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.workspace_memberships','UPDATE')
     OR has_table_privilege('happy_tenant_bootstrap_owner','private.workspace_memberships','DELETE') THEN
    RAISE EXCEPTION 'Tenant bootstrap owner has mutation privileges beyond INSERT';
  END IF;
END
$assert$;

COMMIT;
