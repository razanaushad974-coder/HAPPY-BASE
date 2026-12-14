-- Re-check live tenant membership whenever an authenticated executor resolves a request.
-- Revoked organization/workspace members must not retain access to request payloads.
BEGIN;

-- The resolver is SECURITY DEFINER under this narrowly scoped owner. Permit that
-- owner to invoke the existing SECURITY DEFINER scope-lock helper; do not grant
-- this helper to API roles or PUBLIC.
GRANT EXECUTE ON FUNCTION public.happy_lock_active_tenant_scope(uuid,uuid)
  TO happy_execution_request_create_rpc_owner;

CREATE OR REPLACE FUNCTION public.resolve_authenticated_execution_request(
  p_request_id text
)
RETURNS TABLE(
  request_id text,
  task_id text,
  mission_id text,
  requester_user_id uuid,
  executor_user_id uuid,
  organization_id uuid,
  workspace_id uuid,
  capability text,
  action text,
  input jsonb,
  target_reference jsonb,
  requires_approval boolean,
  risk text,
  approval_status text,
  required_approval_role text,
  status text,
  input_digest text,
  envelope_digest text,
  created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT
    r.request_id, r.task_id, r.mission_id, r.requester_user_id, r.executor_user_id,
    r.organization_id, r.workspace_id, r.capability, r.action, r.input, r.target_reference,
    r.requires_approval, r.risk, r.approval_status, r.required_approval_role, r.status,
    r.input_digest, r.envelope_digest, r.created_at
  FROM private.execution_requests r
  WHERE p_request_id IS NOT NULL
    AND length(btrim(p_request_id)) > 0
    AND r.request_id = p_request_id
    AND r.executor_user_id = private.happy_current_authenticated_user_id()
    AND public.happy_lock_active_tenant_scope(r.organization_id, r.workspace_id)
    AND r.capability IS NOT NULL
  LIMIT 1;
$function$;

DO $assert$
DECLARE
  v_owner name;
BEGIN
  SELECT pg_get_userbyid(proowner) INTO v_owner
    FROM pg_proc
   WHERE oid = 'public.resolve_authenticated_execution_request(text)'::regprocedure;

  IF v_owner <> 'happy_execution_request_create_rpc_owner' THEN
    RAISE EXCEPTION 'Execution request resolver owner changed unexpectedly';
  END IF;
  IF NOT has_function_privilege(
    'happy_execution_request_create_rpc_owner',
    'public.happy_lock_active_tenant_scope(uuid,uuid)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'Execution request resolver owner cannot call active tenant scope lock';
  END IF;
  IF has_function_privilege('anon',
       'public.resolve_authenticated_execution_request(text)','EXECUTE')
     OR has_function_privilege('service_role',
       'public.resolve_authenticated_execution_request(text)','EXECUTE') THEN
    RAISE EXCEPTION 'Execution request resolver is exposed to a forbidden API role';
  END IF;
END
$assert$;

COMMIT;
