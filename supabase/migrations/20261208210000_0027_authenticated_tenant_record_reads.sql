-- Authenticated tenant-scoped read RPCs for the Workspace memory repository.
-- The memory adapter uses these narrow RPCs instead of depending on direct
-- table reads. Existing founder read-model access remains governed by its
-- separate authenticated RLS policy and is not changed by this migration.
BEGIN;

CREATE OR REPLACE FUNCTION public.happy_get_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_entity_type text,
  p_record_id text
)
RETURNS public.happy_tenant_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $get$
DECLARE
  v_actor uuid;
  v_record public.happy_tenant_records%rowtype;
BEGIN
  v_actor := private.happy_current_authenticated_user_id();
  IF v_actor IS NULL
     OR p_record_id IS NULL OR length(btrim(p_record_id)) = 0
     OR p_entity_type IS NULL OR p_entity_type NOT IN (
       'USER','WORKSPACE','PROJECT','COMMAND','MISSION','TASK','EXECUTION',
       'VERIFICATION','VERIFICATION_REQUEST','EVIDENCE','MEMORY','APPROVAL','AUDIT_EVENT'
     ) THEN
    RAISE EXCEPTION 'INVALID_RECORD_INPUT' USING ERRCODE = '22023';
  END IF;

  IF NOT public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) THEN
    RAISE EXCEPTION 'TENANT_SCOPE_DENIED' USING ERRCODE = '42501';
  END IF;

  SELECT r.* INTO v_record
    FROM public.happy_tenant_records r
   WHERE r.organization_id = p_organization_id
     AND r.workspace_id = p_workspace_id
     AND r.user_id = v_actor
     AND r.entity_type = p_entity_type
     AND r.record_id = p_record_id;

  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN v_record;
END;
$get$;

CREATE OR REPLACE FUNCTION public.happy_list_tenant_records(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_entity_type text,
  p_limit integer
)
RETURNS SETOF public.happy_tenant_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $list$
DECLARE
  v_actor uuid;
BEGIN
  v_actor := private.happy_current_authenticated_user_id();
  IF v_actor IS NULL
     OR p_limit IS NULL OR p_limit < 1 OR p_limit > 500
     OR (p_entity_type IS NOT NULL AND p_entity_type NOT IN (
       'USER','WORKSPACE','PROJECT','COMMAND','MISSION','TASK','EXECUTION',
       'VERIFICATION','VERIFICATION_REQUEST','EVIDENCE','MEMORY','APPROVAL','AUDIT_EVENT'
     )) THEN
    RAISE EXCEPTION 'INVALID_RECORD_QUERY' USING ERRCODE = '22023';
  END IF;

  IF NOT public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) THEN
    RAISE EXCEPTION 'TENANT_SCOPE_DENIED' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
    SELECT r.*
      FROM public.happy_tenant_records r
     WHERE r.organization_id = p_organization_id
       AND r.workspace_id = p_workspace_id
       AND r.user_id = v_actor
       AND (p_entity_type IS NULL OR r.entity_type = p_entity_type)
     ORDER BY r.updated_at DESC, r.record_id ASC
     LIMIT p_limit;
END;
$list$;

-- PostgreSQL requires the target owner to have CREATE on the containing
-- schema during ownership transfer. Grant it only inside this transaction.
GRANT CREATE ON SCHEMA public TO happy_tenant_scope_rpc_owner;

ALTER FUNCTION public.happy_get_tenant_record(uuid,uuid,text,text)
  OWNER TO happy_tenant_scope_rpc_owner;
ALTER FUNCTION public.happy_list_tenant_records(uuid,uuid,text,integer)
  OWNER TO happy_tenant_scope_rpc_owner;

REVOKE CREATE ON SCHEMA public FROM happy_tenant_scope_rpc_owner;

REVOKE ALL ON FUNCTION public.happy_get_tenant_record(uuid,uuid,text,text)
  FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.happy_list_tenant_records(uuid,uuid,text,integer)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.happy_get_tenant_record(uuid,uuid,text,text)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.happy_list_tenant_records(uuid,uuid,text,integer)
  TO authenticated;

DO $assert$
BEGIN
  IF has_table_privilege('anon','public.happy_tenant_records','SELECT') THEN
    RAISE EXCEPTION 'Anonymous users must not directly read tenant records';
  END IF;
  IF NOT has_function_privilege('authenticated',
       'public.happy_get_tenant_record(uuid,uuid,text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated',
       'public.happy_list_tenant_records(uuid,uuid,text,integer)','EXECUTE')
     OR has_function_privilege('anon',
       'public.happy_get_tenant_record(uuid,uuid,text,text)','EXECUTE')
     OR has_function_privilege('service_role',
       'public.happy_list_tenant_records(uuid,uuid,text,integer)','EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated tenant read RPC grants are not exact';
  END IF;
END
$assert$;

COMMIT;
