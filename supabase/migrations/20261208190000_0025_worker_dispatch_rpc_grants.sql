-- HAPPY isolated worker dispatch role and exact RPC grants.
-- The role is deliberately NOLOGIN. An operator may later enable LOGIN only
-- after the secret path, session_user proof, principal row, and tenant grants
-- are ready. No password or tenant identity is created here.
BEGIN;

DO $role$
DECLARE
  v_role pg_catalog.pg_roles%rowtype;
  v_execute_count integer;
  v_allowed regprocedure[] := ARRAY[
    'private.happy_require_worker_principal(text)'::regprocedure,
    'private.happy_worker_list_authorized_tenant_scopes()'::regprocedure,
    'private.happy_worker_claim_mission_task(uuid,uuid,uuid,uuid,text,text,text,integer)'::regprocedure,
    'private.happy_worker_enqueue_mission_dispatch(uuid,uuid,uuid,uuid,text,text,uuid,text,bigint,text,text,text,text,text,jsonb)'::regprocedure,
    'private.happy_worker_heartbeat_mission_task_lease(uuid,uuid,uuid,uuid,text,text,uuid,text,bigint,integer)'::regprocedure,
    'private.happy_worker_claim_dispatch_outbox(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint)'::regprocedure,
    'private.happy_worker_claim_next_dispatch_outbox(uuid,uuid,uuid,uuid,text)'::regprocedure,
    'private.happy_worker_record_dispatch_outcome(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,text,jsonb)'::regprocedure,
    'private.happy_worker_claim_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,text,text)'::regprocedure,
    'private.happy_worker_complete_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,uuid,jsonb)'::regprocedure,
    'private.happy_worker_append_dispatch_reconciliation_evidence(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text,timestamptz,jsonb)'::regprocedure,
    'private.happy_worker_list_dispatch_reconciliation_evidence(uuid,uuid,uuid,uuid,uuid,text,text,text)'::regprocedure,
    'private.happy_worker_lookup_execution_invocation(uuid,uuid,uuid,uuid,text,text)'::regprocedure,
    'private.happy_worker_get_tenant_record(uuid,uuid,uuid,text,text)'::regprocedure,
    'private.happy_worker_list_tenant_records(uuid,uuid,uuid,text,integer)'::regprocedure,
    'private.happy_worker_create_tenant_record(uuid,uuid,uuid,text,text,jsonb)'::regprocedure,
    'private.happy_worker_update_tenant_record(uuid,uuid,uuid,text,text,bigint,jsonb)'::regprocedure,
    'private.happy_worker_delete_tenant_record(uuid,uuid,uuid,text,text,bigint)'::regprocedure
  ];
BEGIN
  SELECT * INTO v_role FROM pg_catalog.pg_roles
   WHERE rolname = 'happy_worker_dispatch';
  IF NOT FOUND THEN
    CREATE ROLE happy_worker_dispatch
      NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;
  ELSIF v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolcreaterole
     OR v_role.rolcreatedb OR v_role.rolreplication OR v_role.rolbypassrls
     OR v_role.rolinherit THEN
    RAISE EXCEPTION 'Existing happy_worker_dispatch role has unsafe attributes';
  END IF;
END
$role$;

ALTER ROLE happy_worker_dispatch
  SET statement_timeout = '30s';
ALTER ROLE happy_worker_dispatch
  SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE happy_worker_dispatch
  SET lock_timeout = '5s';
ALTER ROLE happy_worker_dispatch
  SET search_path = pg_catalog, private;

GRANT USAGE ON SCHEMA private TO happy_worker_dispatch;

-- Reset this role's explicit ACLs before assigning the fixed RPC surface.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA private, public
  FROM happy_worker_dispatch;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA private, public
  FROM happy_worker_dispatch;
REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA private
  FROM happy_worker_dispatch;

-- These private trigger/validation helpers are not worker RPCs. Remove the
-- default PUBLIC EXECUTE ACL so schema USAGE cannot expose them to the worker.
REVOKE EXECUTE ON FUNCTION private.guard_execution_request_insert() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION private.guard_execution_request_update() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION private.happy_guard_execution_invocation() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION private.happy_worker_capabilities_valid(text[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION private.reject_execution_request_approval_event_mutation() FROM PUBLIC;

-- Identity and read-only active-scope discovery.
GRANT EXECUTE ON FUNCTION private.happy_require_worker_principal(text)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_list_authorized_tenant_scopes()
  TO happy_worker_dispatch;

-- CONTROL: task/dispatch lifecycle and immutable invocation ledger.
GRANT EXECUTE ON FUNCTION private.happy_worker_claim_mission_task(uuid,uuid,uuid,uuid,text,text,text,integer)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_enqueue_mission_dispatch(uuid,uuid,uuid,uuid,text,text,uuid,text,bigint,text,text,text,text,text,jsonb)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_heartbeat_mission_task_lease(uuid,uuid,uuid,uuid,text,text,uuid,text,bigint,integer)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_claim_dispatch_outbox(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_claim_next_dispatch_outbox(uuid,uuid,uuid,uuid,text)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_record_dispatch_outcome(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,text,jsonb)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_claim_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,text,text)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_complete_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,uuid,jsonb)
  TO happy_worker_dispatch;

-- VERIFY: reconciliation evidence and invocation lookup.
GRANT EXECUTE ON FUNCTION private.happy_worker_append_dispatch_reconciliation_evidence(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text,timestamptz,jsonb)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_list_dispatch_reconciliation_evidence(uuid,uuid,uuid,uuid,uuid,text,text,text)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_lookup_execution_invocation(uuid,uuid,uuid,uuid,text,text)
  TO happy_worker_dispatch;

-- PERSIST: five tenant-record RPCs only. PERSIST is not a task capability.
GRANT EXECUTE ON FUNCTION private.happy_worker_get_tenant_record(uuid,uuid,uuid,text,text)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_list_tenant_records(uuid,uuid,uuid,text,integer)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_create_tenant_record(uuid,uuid,uuid,text,text,jsonb)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_update_tenant_record(uuid,uuid,uuid,text,text,bigint,jsonb)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_delete_tenant_record(uuid,uuid,uuid,text,text,bigint)
  TO happy_worker_dispatch;

DO $assert$
DECLARE v_role pg_catalog.pg_roles%rowtype;
BEGIN
  SELECT * INTO v_role FROM pg_catalog.pg_roles
   WHERE rolname = 'happy_worker_dispatch';
  IF NOT FOUND OR v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolcreaterole
     OR v_role.rolcreatedb OR v_role.rolreplication OR v_role.rolbypassrls
     OR v_role.rolinherit THEN
    RAISE EXCEPTION 'happy_worker_dispatch must remain a restricted NOLOGIN role';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    WHERE m.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname='happy_worker_dispatch')
  ) THEN
    RAISE EXCEPTION 'happy_worker_dispatch must not inherit owner or other role memberships';
  END IF;
  IF has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','SELECT')
     OR has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','INSERT')
     OR has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','UPDATE')
     OR has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','DELETE')
     OR has_table_privilege('happy_worker_dispatch','private.happy_worker_principal_registry','SELECT')
     OR has_table_privilege('happy_worker_dispatch','private.happy_worker_tenant_grants','SELECT') THEN
    RAISE EXCEPTION 'happy_worker_dispatch must not receive direct tenant or registry table access';
  END IF;
  IF has_function_privilege('happy_worker_dispatch',
       'private.happy_worker_execution_capability_allowed(uuid,uuid,uuid,uuid,text)','EXECUTE')
     OR has_function_privilege('happy_worker_dispatch',
       'private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Worker must not directly execute internal authorization predicates';
  END IF;
END
$assert$;

COMMIT;
