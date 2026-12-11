-- SUPERSEDED ASSERTION ONLY.
-- The canonical tenant-scope helper is defined and owned by
-- happy_worker_registry_owner in migration 0016. The scheduler owner receives
-- EXECUTE there. Do not redefine or transfer this helper in the ledger delta.
BEGIN;
DO $assert$
DECLARE v_owner text; v_definer boolean; v_config text[];
BEGIN
  SELECT pg_get_userbyid(p.proowner),p.prosecdef,p.proconfig
    INTO v_owner,v_definer,v_config
    FROM pg_catalog.pg_proc p
   WHERE p.oid='private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)'::regprocedure;
  IF v_owner IS DISTINCT FROM 'happy_worker_registry_owner'
     OR v_definer IS DISTINCT FROM true
     OR NOT (coalesce(v_config,'{}'::text[]) @> ARRAY['search_path=pg_catalog']) THEN
    RAISE EXCEPTION 'HAPPY_CANONICAL_TENANT_SCOPE_POLICY_OWNER_OR_CONFIG_INVALID';
  END IF;
  IF NOT has_function_privilege('happy_worker_scheduler_rpc_owner',
       'private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)','EXECUTE') THEN
    RAISE EXCEPTION 'HAPPY_SCHEDULER_OWNER_MISSING_CANONICAL_SCOPE_HELPER_EXECUTE';
  END IF;
END
$assert$;
COMMIT;
