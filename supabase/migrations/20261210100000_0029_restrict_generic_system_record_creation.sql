-- Restrict generic tenant-record creation to user-authored domain records.
-- Verification, approval, evidence, and audit records must be written only by
-- their dedicated trusted workflows; generic CRUD must not be able to forge them.
CREATE OR REPLACE FUNCTION public.happy_create_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_entity_type text,
  p_record_id text,
  p_data jsonb
)
RETURNS public.happy_tenant_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $create$
DECLARE
  v_actor uuid;
  v_record public.happy_tenant_records%rowtype;
BEGIN
  v_actor := private.happy_current_authenticated_user_id();
  IF v_actor IS NULL
     OR NOT public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) THEN
    RAISE EXCEPTION 'TENANT_SCOPE_DENIED' USING errcode = '42501';
  END IF;

  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object'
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
    RAISE EXCEPTION 'SYSTEM_RECORD_WRITE_REQUIRES_TRUSTED_WORKFLOW'
      USING errcode = '42501';
  END IF;

  INSERT INTO public.happy_tenant_records
    (organization_id, workspace_id, user_id, entity_type, record_id, version, data)
  VALUES
    (p_organization_id, p_workspace_id, v_actor, p_entity_type, p_record_id, 1, p_data)
  RETURNING * INTO v_record;

  RETURN v_record;
END;
$create$;

-- CREATE OR REPLACE preserves the existing owner; restate the narrow RPC ACL.
REVOKE ALL ON FUNCTION public.happy_create_tenant_record(uuid, uuid, text, text, jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.happy_create_tenant_record(uuid, uuid, text, text, jsonb)
  TO authenticated;
