-- Generic tenant-record CRUD must never mutate system-owned records.
-- Trusted verification, approval, evidence, and audit workflows use dedicated RPCs.
CREATE OR REPLACE FUNCTION public.happy_update_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_entity_type text,
  p_record_id text,
  p_expected_version bigint,
  p_data jsonb
)
RETURNS public.happy_tenant_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $update$
DECLARE
  v_actor uuid;
  v_record public.happy_tenant_records%rowtype;
  v_exists boolean;
BEGIN
  v_actor := private.happy_current_authenticated_user_id();
  IF v_actor IS NULL
     OR NOT public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) THEN
    RAISE EXCEPTION 'TENANT_SCOPE_DENIED' USING errcode = '42501';
  END IF;

  IF p_expected_version IS NULL OR p_expected_version < 1
     OR p_data IS NULL OR jsonb_typeof(p_data) <> 'object'
     OR p_record_id IS NULL OR length(btrim(p_record_id)) = 0
     OR p_entity_type IS NULL THEN
    RAISE EXCEPTION 'INVALID_RECORD_INPUT' USING errcode = '22023';
  END IF;

  IF p_entity_type IN (
    'VERIFICATION',
    'VERIFICATION_REQUEST',
    'EVIDENCE',
    'APPROVAL',
    'AUDIT_EVENT'
  ) THEN
    RAISE EXCEPTION 'SYSTEM_RECORD_MUTATION_REQUIRES_TRUSTED_WORKFLOW'
      USING errcode = '42501';
  END IF;

  UPDATE public.happy_tenant_records AS r
     SET data = p_data,
         version = r.version + 1,
         updated_at = clock_timestamp()
   WHERE r.organization_id = p_organization_id
     AND r.workspace_id = p_workspace_id
     AND r.user_id = v_actor
     AND r.entity_type = p_entity_type
     AND r.record_id = p_record_id
     AND r.version = p_expected_version
   RETURNING r.* INTO v_record;

  IF FOUND THEN
    RETURN v_record;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.happy_tenant_records AS r
     WHERE r.organization_id = p_organization_id
       AND r.workspace_id = p_workspace_id
       AND r.user_id = v_actor
       AND r.entity_type = p_entity_type
       AND r.record_id = p_record_id
  ) INTO v_exists;

  IF v_exists THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING errcode = '40001';
  END IF;

  RAISE EXCEPTION 'RECORD_NOT_FOUND' USING errcode = 'P0002';
END;
$update$;

CREATE OR REPLACE FUNCTION public.happy_delete_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_entity_type text,
  p_record_id text,
  p_expected_version bigint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $delete$
DECLARE
  v_actor uuid;
  v_deleted boolean;
  v_exists boolean;
BEGIN
  v_actor := private.happy_current_authenticated_user_id();
  IF v_actor IS NULL
     OR NOT public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) THEN
    RAISE EXCEPTION 'TENANT_SCOPE_DENIED' USING errcode = '42501';
  END IF;

  IF p_expected_version IS NULL OR p_expected_version < 1
     OR p_record_id IS NULL OR length(btrim(p_record_id)) = 0
     OR p_entity_type IS NULL THEN
    RAISE EXCEPTION 'INVALID_RECORD_INPUT' USING errcode = '22023';
  END IF;

  IF p_entity_type IN (
    'VERIFICATION',
    'VERIFICATION_REQUEST',
    'EVIDENCE',
    'APPROVAL',
    'AUDIT_EVENT'
  ) THEN
    RAISE EXCEPTION 'SYSTEM_RECORD_MUTATION_REQUIRES_TRUSTED_WORKFLOW'
      USING errcode = '42501';
  END IF;

  DELETE FROM public.happy_tenant_records AS r
   WHERE r.organization_id = p_organization_id
     AND r.workspace_id = p_workspace_id
     AND r.user_id = v_actor
     AND r.entity_type = p_entity_type
     AND r.record_id = p_record_id
     AND r.version = p_expected_version
  RETURNING true INTO v_deleted;

  IF FOUND THEN
    RETURN true;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.happy_tenant_records AS r
     WHERE r.organization_id = p_organization_id
       AND r.workspace_id = p_workspace_id
       AND r.user_id = v_actor
       AND r.entity_type = p_entity_type
       AND r.record_id = p_record_id
  ) INTO v_exists;

  IF v_exists THEN
    RAISE EXCEPTION 'VERSION_CONFLICT' USING errcode = '40001';
  END IF;

  RETURN false;
END;
$delete$;

-- Preserve the authenticated-user-only RPC boundary after CREATE OR REPLACE.
REVOKE ALL ON FUNCTION public.happy_update_tenant_record(uuid, uuid, text, text, bigint, jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.happy_update_tenant_record(uuid, uuid, text, text, bigint, jsonb)
  TO authenticated;

REVOKE ALL ON FUNCTION public.happy_delete_tenant_record(uuid, uuid, text, text, bigint)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.happy_delete_tenant_record(uuid, uuid, text, text, bigint)
  TO authenticated;
