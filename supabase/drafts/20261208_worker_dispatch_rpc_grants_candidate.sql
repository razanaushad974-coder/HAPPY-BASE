-- HAPPY worker dispatch exact RPC grant candidate. Mirrored by ordered migration 0025.
-- Local PostgreSQL 17 integration must pass before hosted staging apply.
-- The role is NOLOGIN; no password, principal row, or tenant grant is created here.

-- HAPPY isolated worker dispatch role and exact RPC grants.
-- The role is deliberately NOLOGIN. An operator may later enable LOGIN only
-- after the secret path, session_user proof, principal row, and tenant grants
-- are ready. No password or tenant identity is created here.
BEGIN;

DO $role$
DECLARE v_role pg_catalog.pg_roles%rowtype;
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
ALTER ROLE happy_worker_dispatch CONNECTION LIMIT 2;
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
REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public
  FROM happy_worker_dispatch;

-- These private trigger/validation helpers are not worker RPCs. Remove the
-- default PUBLIC EXECUTE ACL so schema USAGE cannot expose them to the worker.
REVOKE EXECUTE ON FUNCTION private.guard_execution_request_insert() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION private.guard_execution_request_update() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION private.happy_guard_execution_invocation() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.happy_worker_capabilities_valid(text[])
  TO happy_worker_registry_owner;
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
  IF v_role.rolconnlimit <> 2
     OR NOT (coalesce(v_role.rolconfig, ARRAY[]::text[]) @> ARRAY[
       'statement_timeout=30s',
       'idle_in_transaction_session_timeout=30s',
       'lock_timeout=5s',
       'search_path=pg_catalog, private'
     ]) THEN
    RAISE EXCEPTION 'happy_worker_dispatch connection bounds or session settings are incomplete';
  END IF;

  SELECT count(*) INTO v_execute_count
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='private'
     AND has_function_privilege('happy_worker_dispatch',p.oid,'EXECUTE');
  IF v_execute_count <> cardinality(v_allowed)
     OR EXISTS (
       SELECT 1 FROM unnest(v_allowed) AS allowed(proc)
        WHERE NOT has_function_privilege('happy_worker_dispatch',allowed.proc::oid,'EXECUTE')
     ) THEN
    RAISE EXCEPTION 'happy_worker_dispatch callable RPC surface is not the exact CONTROL/VERIFY/PERSIST allowlist';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.prosecdef
      AND has_function_privilege('happy_worker_dispatch',p.oid,'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'happy_worker_dispatch must not execute public SECURITY DEFINER functions';
  END IF;

  IF has_schema_privilege('happy_worker_dispatch','private','CREATE')
     OR has_schema_privilege('happy_worker_dispatch','public','CREATE') THEN
    RAISE EXCEPTION 'happy_worker_dispatch must not create objects in application schemas';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_tables t
    WHERE t.schemaname IN ('private','public')
      AND (
        has_table_privilege('happy_worker_dispatch',format('%I.%I',t.schemaname,t.tablename),'SELECT')
        OR has_table_privilege('happy_worker_dispatch',format('%I.%I',t.schemaname,t.tablename),'INSERT')
        OR has_table_privilege('happy_worker_dispatch',format('%I.%I',t.schemaname,t.tablename),'UPDATE')
        OR has_table_privilege('happy_worker_dispatch',format('%I.%I',t.schemaname,t.tablename),'DELETE')
        OR has_table_privilege('happy_worker_dispatch',format('%I.%I',t.schemaname,t.tablename),'TRUNCATE')
        OR has_table_privilege('happy_worker_dispatch',format('%I.%I',t.schemaname,t.tablename),'REFERENCES')
        OR has_table_privilege('happy_worker_dispatch',format('%I.%I',t.schemaname,t.tablename),'TRIGGER')
      )
  ) THEN
    RAISE EXCEPTION 'happy_worker_dispatch must not have direct table privileges';
  END IF;

  IF has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','SELECT')
     OR has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','INSERT')
     OR has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','UPDATE')
     OR has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','DELETE')
     OR has_table_privilege('happy_worker_dispatch','private.happy_worker_principal_registry','SELECT')
     OR has_table_privilege('happy_worker_dispatch','private.happy_worker_tenant_grants','SELECT') THEN
    RAISE EXCEPTION 'happy_worker_dispatch must not receive direct tenant or registry table access';
  END IF;
  IF NOT has_function_privilege('happy_worker_registry_owner','private.happy_worker_capabilities_valid(text[])','EXECUTE')
     OR has_function_privilege('happy_worker_dispatch','private.happy_worker_capabilities_valid(text[])','EXECUTE') THEN
    RAISE EXCEPTION 'Worker capability validation helper is not owner-only';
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
