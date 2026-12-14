-- HAPPY dedicated worker PERSIST RPC EXECUTE grants.
-- Apply only after the dedicated PostgreSQL LOGIN and operator-managed
-- principal/tenant grant rows have been provisioned and independently reviewed.
-- Grants exactly five tenant-record persistence RPCs to active PERSIST workers.
-- No direct table access, owner-role membership, or API/service-role grants.

DO $worker_persist_rpc_grants$
DECLARE
  v_login_role text;
BEGIN
  FOR v_login_role IN
    SELECT p.db_login_role
      FROM private.happy_worker_principal_registry p
      JOIN pg_catalog.pg_roles r ON r.rolname = p.db_login_role
     WHERE r.rolcanlogin = true
       AND r.rolsuper = false
       AND r.rolcreaterole = false
       AND r.rolcreatedb = false
       AND r.rolreplication = false
       AND r.rolbypassrls = false
       AND p.enabled = true
       AND p.activated_at IS NOT NULL
       AND p.revoked_at IS NULL
       AND p.capabilities @> ARRAY['PERSIST']::text[]
  LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA private TO %I', v_login_role);
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION private.happy_worker_get_tenant_record(uuid,uuid,uuid,text,text) TO %I',
      v_login_role
    );
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION private.happy_worker_list_tenant_records(uuid,uuid,uuid,text,integer) TO %I',
      v_login_role
    );
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION private.happy_worker_create_tenant_record(uuid,uuid,uuid,text,text,jsonb) TO %I',
      v_login_role
    );
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION private.happy_worker_update_tenant_record(uuid,uuid,uuid,text,text,bigint,jsonb) TO %I',
      v_login_role
    );
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION private.happy_worker_delete_tenant_record(uuid,uuid,uuid,text,text,bigint) TO %I',
      v_login_role
    );
  END LOOP;
END;
$worker_persist_rpc_grants$;

-- Verify as the dedicated LOGIN:
-- * the five RPCs above are executable;
-- * direct SELECT/INSERT/UPDATE/DELETE on public.happy_tenant_records is denied;
-- * no membership in happy_worker_tenant_persistence_rpc_owner or registry owner;
-- * CONTROL-only, AI-only, and API roles do not receive these PERSIST grants.
