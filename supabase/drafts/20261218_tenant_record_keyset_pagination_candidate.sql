-- HAPPY tenant-record keyset pagination candidate.
-- STATUS: DESIGN ONLY. NOT AN ORDERED MIGRATION.
-- DO NOT APPLY to hosted/shared/production Supabase.
--
-- Prerequisites:
--   * canonical tenant identity baseline 0001;
--   * tenant-scope owner role/accessor and 0008 record table;
--   * tenant-scope owner privileges (0009);
--   * authenticated tenant record reads (0027).
--
-- This is additive. It does not alter the existing 0027 list RPC or its
-- historical ordering/contract. The application must not call this RPC until
-- the candidate is locally replayed, adversarially tested, and promoted through
-- the reviewed migration-chain process.
--
-- Page contract:
--   * request at most 500 visible rows; SQL receives page_size + 1 (2..501);
--   * cursor is the last visible row's (entity_type, record_id);
--   * deterministic ascending order follows the tenant-record primary key;
--   * caller scope is always re-derived from auth.uid() and active membership;
--   * the extra row indicates has_more; it is not returned as visible data;
--   * cursor values are selectors only, never authorization.
--
-- This is keyset pagination, not a cross-request MVCC snapshot. Concurrent
-- inserts before the cursor may not appear in the current traversal; inserts
-- after it may appear. Callers needing a point-in-time snapshot must use one
-- database transaction/RPC rather than assuming page requests share a snapshot.

BEGIN;

CREATE OR REPLACE FUNCTION public.happy_list_tenant_records_page(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_entity_type text,
  p_cursor_entity_type text,
  p_cursor_record_id text,
  p_limit integer
)
RETURNS SETOF public.happy_tenant_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $page$
DECLARE
  v_actor uuid;
  v_has_cursor boolean;
BEGIN
  v_actor := private.happy_current_authenticated_user_id();

  IF v_actor IS NULL
     OR p_limit IS NULL OR p_limit < 2 OR p_limit > 501
     OR (p_entity_type IS NOT NULL AND p_entity_type NOT IN (
       'USER','WORKSPACE','PROJECT','COMMAND','MISSION','TASK','EXECUTION',
       'VERIFICATION','VERIFICATION_REQUEST','EVIDENCE','MEMORY','APPROVAL','AUDIT_EVENT'
     )) THEN
    RAISE EXCEPTION 'INVALID_RECORD_QUERY' USING ERRCODE = '22023';
  END IF;

  v_has_cursor := p_cursor_entity_type IS NOT NULL OR p_cursor_record_id IS NOT NULL;
  IF (p_cursor_entity_type IS NULL) <> (p_cursor_record_id IS NULL)
     OR (v_has_cursor AND (
       p_cursor_entity_type NOT IN (
         'USER','WORKSPACE','PROJECT','COMMAND','MISSION','TASK','EXECUTION',
         'VERIFICATION','VERIFICATION_REQUEST','EVIDENCE','MEMORY','APPROVAL','AUDIT_EVENT'
       )
       OR length(btrim(p_cursor_record_id)) = 0
       OR (p_entity_type IS NOT NULL AND p_cursor_entity_type <> p_entity_type)
     )) THEN
    RAISE EXCEPTION 'INVALID_RECORD_CURSOR' USING ERRCODE = '22023';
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
       AND (
         NOT v_has_cursor
         OR (r.entity_type, r.record_id) > (p_cursor_entity_type, p_cursor_record_id)
       )
     ORDER BY r.entity_type ASC, r.record_id ASC
     LIMIT p_limit;
END;
$page$;

-- Keep the RPC owner identical to the existing authenticated tenant-read RPCs.
GRANT CREATE ON SCHEMA public TO happy_tenant_scope_rpc_owner;
ALTER FUNCTION public.happy_list_tenant_records_page(uuid,uuid,text,text,text,integer)
  OWNER TO happy_tenant_scope_rpc_owner;
REVOKE CREATE ON SCHEMA public FROM happy_tenant_scope_rpc_owner;

REVOKE ALL ON FUNCTION public.happy_list_tenant_records_page(uuid,uuid,text,text,text,integer)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.happy_list_tenant_records_page(uuid,uuid,text,text,text,integer)
  TO authenticated;

DO $assert$
BEGIN
  IF NOT has_function_privilege(
       'authenticated',
       'public.happy_list_tenant_records_page(uuid,uuid,text,text,text,integer)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'anon',
       'public.happy_list_tenant_records_page(uuid,uuid,text,text,text,integer)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'service_role',
       'public.happy_list_tenant_records_page(uuid,uuid,text,text,text,integer)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'PUBLIC',
       'public.happy_list_tenant_records_page(uuid,uuid,text,text,text,integer)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'Tenant keyset page RPC ACL is not exact';
  END IF;
END
$assert$;

COMMIT;
