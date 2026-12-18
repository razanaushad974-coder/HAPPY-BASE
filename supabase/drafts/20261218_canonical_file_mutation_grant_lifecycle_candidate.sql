-- DESIGN-ONLY canonical FILE mutation grant lifecycle candidate.
-- Apply only in a disposable local PostgreSQL/Supabase fixture for review.
-- DO NOT add to supabase/migrations or apply to hosted/shared/production Supabase.
--
-- Prerequisites: canonical identity, tenant persistence, execution request
-- envelope, and exact owner/privilege candidates 0001-0013.
-- Unlike the historical FILE candidates, this file does not redefine identity
-- or execution_requests, does not grant service_role private-table access,
-- does not use BYPASSRLS, and binds the V2 operation_digest to persisted input.
--
-- V1 policy: one FILE operation per approved self-execution request; FOUNDER
-- approval only; no delegated executor; READ is not a mutation grant action.
-- The request's input/target_reference are the immutable source of truth.
-- The executor JWT is required for create, lookup, membership lookup, and consume.
-- A different active FOUNDER JWT is required to approve/reject.
-- Revoke is allowed to the persisted executor or persisted approver.

BEGIN;

DO $role$
DECLARE v_role pg_catalog.pg_roles%rowtype;
BEGIN
  SELECT * INTO v_role FROM pg_catalog.pg_roles
   WHERE rolname='happy_file_grant_lifecycle_rpc_owner';
  IF NOT FOUND THEN
    CREATE ROLE happy_file_grant_lifecycle_rpc_owner
      NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOREPLICATION NOBYPASSRLS;
  ELSIF v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolcreaterole
     OR v_role.rolcreatedb OR v_role.rolreplication
     OR v_role.rolbypassrls OR v_role.rolinherit THEN
    RAISE EXCEPTION 'Existing happy_file_grant_lifecycle_rpc_owner has unsafe attributes';
  END IF;
END
$role$;
GRANT happy_file_grant_lifecycle_rpc_owner TO postgres;

CREATE TABLE private.file_mutation_approval_grants (
  grant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id text NOT NULL UNIQUE
    REFERENCES private.execution_requests(request_id) ON DELETE RESTRICT,
  task_id text NOT NULL,
  mission_id text NOT NULL,
  requester_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  executor_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  approver_user_id uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  target_entity_type text NOT NULL CHECK (target_entity_type='FILE'),
  target_entity_id text NOT NULL CHECK (length(btrim(target_entity_id)) BETWEEN 1 AND 240),
  operation text NOT NULL CHECK (operation IN ('CREATE','MODIFY','COPY','MOVE','RENAME','DELETE')),
  source_path text NOT NULL CHECK (length(btrim(source_path)) BETWEEN 1 AND 1024),
  destination_path text,
  operation_digest text NOT NULL CHECK (operation_digest ~ '^[0-9a-f]{64}$'),
  required_role text NOT NULL DEFAULT 'FOUNDER' CHECK (required_role='FOUNDER'),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','APPROVED','REJECTED','REVOKED','CONSUMED')),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  decided_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  decision_reason text,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT happy_file_grant_requester_executor_self_v1
    CHECK (requester_user_id=executor_user_id),
  CONSTRAINT happy_file_grant_no_self_approval
    CHECK (approver_user_id IS NULL OR
      (approver_user_id<>requester_user_id AND approver_user_id<>executor_user_id)),
  CONSTRAINT happy_file_grant_workspace_fk
    FOREIGN KEY (organization_id,workspace_id)
    REFERENCES private.workspaces(organization_id,workspace_id) ON DELETE RESTRICT,
  CONSTRAINT happy_file_grant_state_consistency CHECK (
    (status='PENDING' AND approver_user_id IS NULL AND decided_at IS NULL
      AND decided_by IS NULL AND decision_reason IS NULL AND consumed_at IS NULL)
    OR
    (status IN ('APPROVED','REJECTED') AND approver_user_id IS NOT NULL
      AND decided_at IS NOT NULL AND decided_by=approver_user_id
      AND decision_reason IS NOT NULL AND length(btrim(decision_reason))>0
      AND consumed_at IS NULL)
    OR
    (status='REVOKED' AND decided_at IS NOT NULL AND decided_by IS NOT NULL
      AND decision_reason IS NOT NULL AND length(btrim(decision_reason))>0
      AND consumed_at IS NULL)
    OR
    (status='CONSUMED' AND approver_user_id IS NOT NULL
      AND decided_at IS NOT NULL AND decided_by=approver_user_id
      AND decision_reason IS NOT NULL AND length(btrim(decision_reason))>0
      AND consumed_at IS NOT NULL)
  )
);

CREATE INDEX happy_file_grants_scope_status_expiry_idx
  ON private.file_mutation_approval_grants(organization_id,workspace_id,status,expires_at);
CREATE INDEX happy_file_grants_executor_status_idx
  ON private.file_mutation_approval_grants(executor_user_id,status,expires_at);

CREATE TABLE private.file_mutation_approval_events (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id uuid NOT NULL REFERENCES private.file_mutation_approval_grants(grant_id) ON DELETE RESTRICT,
  actor_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  event_type text NOT NULL CHECK (event_type IN ('CREATED','APPROVED','REJECTED','REVOKED','CONSUMED')),
  reason text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX happy_file_grant_events_grant_idx
  ON private.file_mutation_approval_events(grant_id,occurred_at,event_id);

ALTER TABLE private.file_mutation_approval_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.file_mutation_approval_events ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION private.happy_file_mutation_operation_input(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path=pg_catalog
AS $operation_input$
DECLARE
  v_operation jsonb;
  v_keys text[];
BEGIN
  IF p_input IS NULL OR jsonb_typeof(p_input)<>'object' THEN RETURN NULL; END IF;

  IF p_input ? 'changes' OR p_input ? 'fileChanges' THEN
    IF p_input ? 'changes' AND p_input ? 'fileChanges' THEN RETURN NULL; END IF;
    SELECT array_agg(k) INTO v_keys FROM jsonb_object_keys(p_input) AS k;
    IF EXISTS (SELECT 1 FROM unnest(coalesce(v_keys,ARRAY[]::text[])) k
               WHERE k NOT IN ('changes','fileChanges')) THEN RETURN NULL; END IF;
    v_operation := CASE WHEN p_input ? 'changes' THEN p_input->'changes' ELSE p_input->'fileChanges' END;
    IF jsonb_typeof(v_operation)<>'array' THEN RETURN NULL; END IF;
    IF jsonb_array_length(v_operation)<>1 THEN RETURN NULL; END IF;
    v_operation := v_operation->0;
  ELSE
    v_operation := p_input;
  END IF;

  IF jsonb_typeof(v_operation)<>'object' THEN RETURN NULL; END IF;
  SELECT array_agg(k) INTO v_keys FROM jsonb_object_keys(v_operation) AS k;
  IF EXISTS (SELECT 1 FROM unnest(coalesce(v_keys,ARRAY[]::text[])) k
             WHERE k NOT IN ('operation','action','path','destinationPath','content','expectedPreviousContentHash')) THEN
    RETURN NULL;
  END IF;
  IF v_operation ? 'operation' AND jsonb_typeof(v_operation->'operation')<>'string' THEN RETURN NULL; END IF;
  IF v_operation ? 'action' AND jsonb_typeof(v_operation->'action')<>'string' THEN RETURN NULL; END IF;
  IF v_operation ? 'operation' AND v_operation ? 'action'
     AND v_operation->>'operation' IS DISTINCT FROM v_operation->>'action' THEN RETURN NULL; END IF;
  IF coalesce(v_operation->>'operation',v_operation->>'action') NOT IN
     ('CREATE','MODIFY','COPY','MOVE','RENAME','DELETE') THEN RETURN NULL; END IF;
  IF jsonb_typeof(v_operation->'path')<>'string'
     OR length(btrim(v_operation->>'path'))=0
     OR (v_operation ? 'destinationPath' AND jsonb_typeof(v_operation->'destinationPath')<>'string')
     OR (v_operation ? 'content' AND jsonb_typeof(v_operation->'content')<>'string')
     OR (v_operation ? 'expectedPreviousContentHash' AND jsonb_typeof(v_operation->'expectedPreviousContentHash')<>'string') THEN
    RETURN NULL;
  END IF;
  IF v_operation ? 'expectedPreviousContentHash' AND length(btrim(v_operation->>'expectedPreviousContentHash'))=0 THEN RETURN NULL; END IF;
  IF (v_operation->>'path') ~ '[[:cntrl:]]'
     OR left(v_operation->>'path',1) IN ('/','\')
     OR (v_operation->>'path') ~ '^[A-Za-z]:'
     OR replace(v_operation->>'path','\','/') ~ '(^|/)\.\.(/|$)' THEN RETURN NULL; END IF;
  IF v_operation ? 'destinationPath' AND (
       length(btrim(v_operation->>'destinationPath'))=0
       OR (v_operation->>'destinationPath') ~ '[[:cntrl:]]'
       OR left(v_operation->>'destinationPath',1) IN ('/','\')
       OR (v_operation->>'destinationPath') ~ '^[A-Za-z]:'
       OR replace(v_operation->>'destinationPath','\','/') ~ '(^|/)\.\.(/|$)'
     ) THEN RETURN NULL; END IF;

  CASE coalesce(v_operation->>'operation',v_operation->>'action')
    WHEN 'CREATE' THEN
      IF NOT (v_operation ? 'content') OR v_operation ? 'destinationPath'
         OR v_operation ? 'expectedPreviousContentHash' THEN RETURN NULL; END IF;
    WHEN 'MODIFY' THEN
      IF NOT (v_operation ? 'content') OR v_operation ? 'destinationPath' THEN RETURN NULL; END IF;
    WHEN 'COPY','MOVE','RENAME' THEN
      IF NOT (v_operation ? 'destinationPath') OR v_operation ? 'content'
         OR v_operation ? 'expectedPreviousContentHash'
         OR v_operation->>'path'=v_operation->>'destinationPath' THEN RETURN NULL; END IF;
    WHEN 'DELETE' THEN
      IF v_operation ? 'content' OR v_operation ? 'destinationPath'
         OR v_operation ? 'expectedPreviousContentHash' THEN RETURN NULL; END IF;
  END CASE;
  RETURN v_operation;
END;
$operation_input$;

CREATE OR REPLACE FUNCTION private.happy_file_mutation_operation_digest_v2(
  p_request_id text,
  p_request_action text,
  p_task_id text,
  p_mission_id text,
  p_capability text,
  p_action text,
  p_source_path text,
  p_destination_path text,
  p_content text,
  p_expected_previous_content_hash text,
  p_target_entity_type text,
  p_target_entity_id text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path=pg_catalog
AS $digest$
SELECT encode(extensions.digest(convert_to(
  'HAPPY_FILE_MUTATION_OPERATION_V2' || E'\n' ||
  'requestId=' || octet_length(convert_to(p_request_id,'UTF8'))::text || ':' || p_request_id || E'\n' ||
  'requestAction=' || octet_length(convert_to(p_request_action,'UTF8'))::text || ':' || p_request_action || E'\n' ||
  'taskId=' || octet_length(convert_to(p_task_id,'UTF8'))::text || ':' || p_task_id || E'\n' ||
  'missionId=' || octet_length(convert_to(p_mission_id,'UTF8'))::text || ':' || p_mission_id || E'\n' ||
  'capability=' || octet_length(convert_to(p_capability,'UTF8'))::text || ':' || p_capability || E'\n' ||
  'action=' || octet_length(convert_to(p_action,'UTF8'))::text || ':' || p_action || E'\n' ||
  'sourcePath=' || octet_length(convert_to(p_source_path,'UTF8'))::text || ':' || p_source_path || E'\n' ||
  CASE WHEN p_destination_path IS NULL THEN 'destinationPath=-1:' || E'\n'
       ELSE 'destinationPath=' || octet_length(convert_to(p_destination_path,'UTF8'))::text || ':' || p_destination_path || E'\n' END ||
  CASE WHEN p_content IS NULL THEN 'content=-1:' || E'\n'
       ELSE 'content=' || octet_length(convert_to(p_content,'UTF8'))::text || ':' || p_content || E'\n' END ||
  CASE WHEN p_expected_previous_content_hash IS NULL THEN 'expectedPreviousContentHash=-1:' || E'\n'
       ELSE 'expectedPreviousContentHash=' || octet_length(convert_to(p_expected_previous_content_hash,'UTF8'))::text || ':' || p_expected_previous_content_hash || E'\n' END ||
  CASE WHEN p_target_entity_type IS NULL THEN 'targetEntityType=-1:' || E'\n'
       ELSE 'targetEntityType=' || octet_length(convert_to(p_target_entity_type,'UTF8'))::text || ':' || p_target_entity_type || E'\n' END ||
  CASE WHEN p_target_entity_id IS NULL THEN 'targetEntityId=-1:' || E'\n'
       ELSE 'targetEntityId=' || octet_length(convert_to(p_target_entity_id,'UTF8'))::text || ':' || p_target_entity_id || E'\n' END,
  'UTF8'),'sha256'),'hex');
$digest$;

-- Least-privilege RLS: the NOLOGIN function owner can see only the caller's
-- exact active-scope request and grant. Membership tables are SELECT-only.
DO $identity_policies$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['organizations','workspaces','organization_memberships','workspace_memberships'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS happy_file_grant_owner_select ON private.%I',t);
    EXECUTE format('CREATE POLICY happy_file_grant_owner_select ON private.%I FOR SELECT TO happy_file_grant_lifecycle_rpc_owner USING (true)',t);
  END LOOP;
END
$identity_policies$;

GRANT USAGE ON SCHEMA private,public,extensions TO happy_file_grant_lifecycle_rpc_owner;
GRANT EXECUTE ON FUNCTION private.happy_current_authenticated_user_id()
  TO happy_file_grant_lifecycle_rpc_owner;
GRANT EXECUTE ON FUNCTION public.happy_has_active_tenant_scope(uuid,uuid)
  TO happy_file_grant_lifecycle_rpc_owner;
GRANT EXECUTE ON FUNCTION extensions.digest(bytea,text)
  TO happy_file_grant_lifecycle_rpc_owner;
GRANT EXECUTE ON FUNCTION private.happy_file_mutation_operation_input(jsonb)
  TO happy_file_grant_lifecycle_rpc_owner;
GRANT EXECUTE ON FUNCTION private.happy_file_mutation_operation_digest_v2(text,text,text,text,text,text,text,text,text,text,text,text)
  TO happy_file_grant_lifecycle_rpc_owner;

-- Read-only table grants are bounded by the role-specific RLS policies below.
-- Rowtype locking reads (SELECT ... FOR SHARE) need the complete row descriptor;
-- the NOLOGIN owner receives no identity/request INSERT, UPDATE, or DELETE.
GRANT SELECT ON
  private.organizations,private.workspaces,
  private.organization_memberships,private.workspace_memberships,
  private.execution_requests
TO happy_file_grant_lifecycle_rpc_owner;

DROP POLICY IF EXISTS happy_file_grant_owner_request_select ON private.execution_requests;
CREATE POLICY happy_file_grant_owner_request_select ON private.execution_requests
FOR SELECT TO happy_file_grant_lifecycle_rpc_owner
USING (
  public.happy_has_active_tenant_scope(organization_id,workspace_id)
  AND (
    executor_user_id=private.happy_current_authenticated_user_id()
    OR EXISTS (
      SELECT 1 FROM private.organization_memberships om
      JOIN private.workspace_memberships wm
        ON wm.organization_id=om.organization_id
       AND wm.workspace_id=execution_requests.workspace_id
       AND wm.user_id=om.user_id AND wm.status='ACTIVE'
      WHERE om.organization_id=execution_requests.organization_id
        AND om.user_id=private.happy_current_authenticated_user_id()
        AND om.status='ACTIVE' AND om.role='FOUNDER'
    )
  )
);

DROP POLICY IF EXISTS happy_file_grant_owner_grant_select ON private.file_mutation_approval_grants;
CREATE POLICY happy_file_grant_owner_grant_select ON private.file_mutation_approval_grants
FOR SELECT TO happy_file_grant_lifecycle_rpc_owner
USING (
  public.happy_has_active_tenant_scope(organization_id,workspace_id)
  AND (
    executor_user_id=private.happy_current_authenticated_user_id()
    OR approver_user_id=private.happy_current_authenticated_user_id()
    OR (
      status='PENDING'
      AND EXISTS (
        SELECT 1 FROM private.organization_memberships om
        JOIN private.workspace_memberships wm
          ON wm.organization_id=om.organization_id
         AND wm.workspace_id=file_mutation_approval_grants.workspace_id
         AND wm.user_id=om.user_id AND wm.status='ACTIVE'
        WHERE om.organization_id=file_mutation_approval_grants.organization_id
          AND om.user_id=private.happy_current_authenticated_user_id()
          AND om.status='ACTIVE' AND om.role='FOUNDER'
      )
    )
  )
);

DROP POLICY IF EXISTS happy_file_grant_owner_grant_insert ON private.file_mutation_approval_grants;
CREATE POLICY happy_file_grant_owner_grant_insert ON private.file_mutation_approval_grants
FOR INSERT TO happy_file_grant_lifecycle_rpc_owner
WITH CHECK (
  executor_user_id=private.happy_current_authenticated_user_id()
  AND requester_user_id=private.happy_current_authenticated_user_id()
  AND approver_user_id IS NULL AND status='PENDING'
  AND decided_at IS NULL AND decided_by IS NULL AND consumed_at IS NULL
  AND public.happy_has_active_tenant_scope(organization_id,workspace_id)
);

DROP POLICY IF EXISTS happy_file_grant_owner_approve_update ON private.file_mutation_approval_grants;
CREATE POLICY happy_file_grant_owner_approve_update ON private.file_mutation_approval_grants
FOR UPDATE TO happy_file_grant_lifecycle_rpc_owner
USING (
  status='PENDING'
  AND requester_user_id<>private.happy_current_authenticated_user_id()
  AND public.happy_has_active_tenant_scope(organization_id,workspace_id)
  AND EXISTS (
    SELECT 1 FROM private.organization_memberships om
    JOIN private.workspace_memberships wm
      ON wm.organization_id=om.organization_id
     AND wm.workspace_id=file_mutation_approval_grants.workspace_id
     AND wm.user_id=om.user_id AND wm.status='ACTIVE'
    WHERE om.organization_id=file_mutation_approval_grants.organization_id
      AND om.user_id=private.happy_current_authenticated_user_id()
      AND om.status='ACTIVE' AND om.role='FOUNDER'
  )
)
WITH CHECK (
  status IN ('APPROVED','REJECTED')
  AND approver_user_id=private.happy_current_authenticated_user_id()
  AND decided_by=private.happy_current_authenticated_user_id()
  AND decided_at IS NOT NULL AND decision_reason IS NOT NULL
  AND public.happy_has_active_tenant_scope(organization_id,workspace_id)
);

DROP POLICY IF EXISTS happy_file_grant_owner_revoke_update ON private.file_mutation_approval_grants;
CREATE POLICY happy_file_grant_owner_revoke_update ON private.file_mutation_approval_grants
FOR UPDATE TO happy_file_grant_lifecycle_rpc_owner
USING (
  status IN ('PENDING','APPROVED')
  AND (executor_user_id=private.happy_current_authenticated_user_id()
       OR approver_user_id=private.happy_current_authenticated_user_id())
  AND public.happy_has_active_tenant_scope(organization_id,workspace_id)
)
WITH CHECK (
  status='REVOKED'
  AND decided_by=private.happy_current_authenticated_user_id()
  AND decided_at IS NOT NULL AND decision_reason IS NOT NULL
  AND public.happy_has_active_tenant_scope(organization_id,workspace_id)
);

DROP POLICY IF EXISTS happy_file_grant_owner_consume_update ON private.file_mutation_approval_grants;
CREATE POLICY happy_file_grant_owner_consume_update ON private.file_mutation_approval_grants
FOR UPDATE TO happy_file_grant_lifecycle_rpc_owner
USING (
  status='APPROVED'
  AND executor_user_id=private.happy_current_authenticated_user_id()
  AND public.happy_has_active_tenant_scope(organization_id,workspace_id)
)
WITH CHECK (
  status='CONSUMED' AND consumed_at IS NOT NULL
  AND executor_user_id=private.happy_current_authenticated_user_id()
  AND public.happy_has_active_tenant_scope(organization_id,workspace_id)
);

DROP POLICY IF EXISTS happy_file_grant_owner_event_insert ON private.file_mutation_approval_events;
CREATE POLICY happy_file_grant_owner_event_insert ON private.file_mutation_approval_events
FOR INSERT TO happy_file_grant_lifecycle_rpc_owner
WITH CHECK (
  actor_user_id=private.happy_current_authenticated_user_id()
  AND EXISTS (
    SELECT 1 FROM private.file_mutation_approval_grants g
    WHERE g.grant_id=file_mutation_approval_events.grant_id
      AND (
        (event_type='CREATED' AND g.executor_user_id=actor_user_id AND g.status='PENDING')
        OR (event_type='APPROVED' AND g.approver_user_id=actor_user_id AND g.status='APPROVED')
        OR (event_type='REJECTED' AND g.approver_user_id=actor_user_id AND g.status='REJECTED')
        OR (event_type='REVOKED' AND g.decided_by=actor_user_id AND g.status='REVOKED')
        OR (event_type='CONSUMED' AND g.executor_user_id=actor_user_id AND g.status='CONSUMED')
      )
  )
);

GRANT SELECT ON private.file_mutation_approval_grants TO happy_file_grant_lifecycle_rpc_owner;
GRANT INSERT (
  request_id,task_id,mission_id,requester_user_id,executor_user_id,
  approver_user_id,organization_id,workspace_id,target_entity_type,
  target_entity_id,operation,source_path,destination_path,operation_digest,
  required_role,status,expires_at
) ON private.file_mutation_approval_grants TO happy_file_grant_lifecycle_rpc_owner;
GRANT UPDATE (
  approver_user_id,status,decided_at,decided_by,decision_reason,consumed_at,updated_at
) ON private.file_mutation_approval_grants TO happy_file_grant_lifecycle_rpc_owner;
GRANT INSERT (grant_id,actor_user_id,event_type,reason,occurred_at)
  ON private.file_mutation_approval_events TO happy_file_grant_lifecycle_rpc_owner;

CREATE OR REPLACE FUNCTION private.guard_file_mutation_grant_insert()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog
AS $insert_guard$
BEGIN
  IF NEW.status<>'PENDING' OR NEW.approver_user_id IS NOT NULL
     OR NEW.decided_at IS NOT NULL OR NEW.decided_by IS NOT NULL
     OR NEW.decision_reason IS NOT NULL OR NEW.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'FILE_GRANT_MUST_START_PENDING';
  END IF;
  RETURN NEW;
END;
$insert_guard$;

CREATE OR REPLACE FUNCTION private.guard_file_mutation_grant_update()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog
AS $update_guard$
BEGIN
  IF ROW(
    NEW.grant_id,NEW.request_id,NEW.task_id,NEW.mission_id,
    NEW.requester_user_id,NEW.executor_user_id,NEW.organization_id,
    NEW.workspace_id,NEW.target_entity_type,NEW.target_entity_id,
    NEW.operation,NEW.source_path,NEW.destination_path,NEW.operation_digest,
    NEW.required_role,NEW.expires_at,NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.grant_id,OLD.request_id,OLD.task_id,OLD.mission_id,
    OLD.requester_user_id,OLD.executor_user_id,OLD.organization_id,
    OLD.workspace_id,OLD.target_entity_type,OLD.target_entity_id,
    OLD.operation,OLD.source_path,OLD.destination_path,OLD.operation_digest,
    OLD.required_role,OLD.expires_at,OLD.created_at
  ) THEN RAISE EXCEPTION 'FILE_GRANT_BINDING_IMMUTABLE'; END IF;

  IF OLD.status='PENDING' AND NEW.status IN ('APPROVED','REJECTED') THEN
    IF NEW.approver_user_id IS NULL OR NEW.decided_by IS DISTINCT FROM NEW.approver_user_id
       OR NEW.decided_at IS NULL OR NEW.decision_reason IS NULL
       OR length(btrim(NEW.decision_reason))=0 OR NEW.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_FILE_GRANT_DECISION';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status='PENDING' AND NEW.status='REVOKED' THEN
    IF NEW.decided_by IS NULL OR NEW.decided_at IS NULL
       OR NEW.decision_reason IS NULL OR length(btrim(NEW.decision_reason))=0
       OR NEW.approver_user_id IS NOT NULL OR NEW.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_FILE_GRANT_REVOCATION';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status='APPROVED' AND NEW.status='REVOKED' THEN
    IF NEW.decided_by IS NULL OR NEW.decided_at IS NULL
       OR NEW.decision_reason IS NULL OR length(btrim(NEW.decision_reason))=0
       OR NEW.approver_user_id IS DISTINCT FROM OLD.approver_user_id
       OR NEW.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_FILE_GRANT_REVOCATION';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status='APPROVED' AND NEW.status='CONSUMED' THEN
    IF NEW.approver_user_id IS DISTINCT FROM OLD.approver_user_id
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decision_reason IS DISTINCT FROM OLD.decision_reason
       OR NEW.consumed_at IS NULL THEN
      RAISE EXCEPTION 'INVALID_FILE_GRANT_CONSUMPTION';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'INVALID_FILE_GRANT_STATE_TRANSITION';
END;
$update_guard$;

CREATE TRIGGER happy_file_grant_guard_insert
BEFORE INSERT ON private.file_mutation_approval_grants
FOR EACH ROW EXECUTE FUNCTION private.guard_file_mutation_grant_insert();
CREATE TRIGGER happy_file_grant_guard_update
BEFORE UPDATE ON private.file_mutation_approval_grants
FOR EACH ROW EXECUTE FUNCTION private.guard_file_mutation_grant_update();

CREATE OR REPLACE FUNCTION private.reject_file_mutation_approval_event_mutation()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog
AS $immutable$
BEGIN RAISE EXCEPTION 'FILE_GRANT_EVENTS_APPEND_ONLY'; END;
$immutable$;
CREATE TRIGGER happy_file_grant_events_immutable
BEFORE UPDATE OR DELETE ON private.file_mutation_approval_events
FOR EACH ROW EXECUTE FUNCTION private.reject_file_mutation_approval_event_mutation();

-- Create one pending grant from the exact persisted, founder-approved FILE
-- request. No operation paths, content, target, or principal IDs are accepted
-- from the RPC caller.
CREATE OR REPLACE FUNCTION public.create_authenticated_file_mutation_approval_grant(
  p_request_id text,
  p_ttl_seconds integer DEFAULT 900
)
RETURNS TABLE(grant_id uuid,request_id text,status text,expires_at timestamptz,operation_digest text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $create$
DECLARE
  v_actor uuid:=private.happy_current_authenticated_user_id();
  v_request private.execution_requests%rowtype;
  v_operation jsonb;
  v_action text;
  v_path text;
  v_destination text;
  v_content text;
  v_previous_hash text;
  v_target_type text;
  v_target_id text;
  v_digest text;
  v_grant private.file_mutation_approval_grants%rowtype;
  v_now timestamptz:=clock_timestamp();
BEGIN
  IF v_actor IS NULL OR p_request_id IS NULL OR length(btrim(p_request_id))=0
     OR p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 60 AND 3600 THEN
    RAISE EXCEPTION 'INVALID_FILE_GRANT_CREATE_INPUT';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM private.execution_requests r
    WHERE r.request_id=p_request_id AND r.executor_user_id=v_actor
      AND r.requester_user_id=v_actor AND r.capability='FILE'
      AND r.status='READY' AND r.approval_status='APPROVED'
      AND r.requires_approval IS TRUE AND r.required_approval_role='FOUNDER'
      AND public.happy_has_active_tenant_scope(r.organization_id,r.workspace_id)
  ) THEN RAISE EXCEPTION 'FILE_EXECUTION_REQUEST_NOT_APPROVED_OR_ACCESS_DENIED'; END IF;

  SELECT r.* INTO v_request FROM private.execution_requests r
   WHERE r.request_id=p_request_id AND r.executor_user_id=v_actor
   FOR SHARE;
  IF NOT FOUND OR v_request.status<>'READY' OR v_request.approval_status<>'APPROVED'
     OR v_request.capability<>'FILE' OR v_request.requester_user_id<>v_actor THEN
    RAISE EXCEPTION 'FILE_EXECUTION_REQUEST_NOT_APPROVED_OR_ACCESS_DENIED';
  END IF;

  v_operation:=private.happy_file_mutation_operation_input(v_request.input);
  IF v_operation IS NULL THEN RAISE EXCEPTION 'INVALID_PERSISTED_FILE_OPERATION'; END IF;
  v_action:=coalesce(v_operation->>'operation',v_operation->>'action');
  v_path:=v_operation->>'path';
  v_destination:=v_operation->>'destinationPath';
  v_content:=v_operation->>'content';
  v_previous_hash:=v_operation->>'expectedPreviousContentHash';
  v_target_type:=v_request.target_reference->>'entityType';
  v_target_id:=v_request.target_reference->>'entityId';
  IF v_action IS DISTINCT FROM v_request.action
     OR v_target_type IS DISTINCT FROM 'FILE'
     OR v_target_id IS NULL OR length(btrim(v_target_id))=0 THEN
    RAISE EXCEPTION 'PERSISTED_FILE_OPERATION_TARGET_MISMATCH';
  END IF;

  v_digest:=private.happy_file_mutation_operation_digest_v2(
    v_request.request_id,v_request.action,v_request.task_id,v_request.mission_id,
    v_request.capability,v_action,v_path,v_destination,v_content,v_previous_hash,
    v_target_type,v_target_id
  );

  INSERT INTO private.file_mutation_approval_grants(
    request_id,task_id,mission_id,requester_user_id,executor_user_id,
    organization_id,workspace_id,target_entity_type,target_entity_id,
    operation,source_path,destination_path,operation_digest,required_role,
    status,expires_at
  ) VALUES (
    v_request.request_id,v_request.task_id,v_request.mission_id,
    v_request.requester_user_id,v_request.executor_user_id,
    v_request.organization_id,v_request.workspace_id,'FILE',v_target_id,
    v_action,v_path,v_destination,v_digest,'FOUNDER','PENDING',
    v_now+make_interval(secs=>p_ttl_seconds)
  ) RETURNING * INTO v_grant;

  INSERT INTO private.file_mutation_approval_events(grant_id,actor_user_id,event_type,reason,occurred_at)
  VALUES (v_grant.grant_id,v_actor,'CREATED','Execution request linked to FILE approval grant',v_now);
  RETURN QUERY SELECT v_grant.grant_id,v_grant.request_id,v_grant.status,v_grant.expires_at,v_grant.operation_digest;
END;
$create$;

-- The decision actor is derived from auth.uid(). Only a distinct active
-- organization FOUNDER with active workspace membership can decide.
CREATE OR REPLACE FUNCTION public.decide_authenticated_file_mutation_approval_grant(
  p_grant_id uuid,p_decision text,p_reason text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $decision$
DECLARE
  v_actor uuid:=private.happy_current_authenticated_user_id();
  v_hint private.file_mutation_approval_grants%rowtype;
  v_grant private.file_mutation_approval_grants%rowtype;
  v_request private.execution_requests%rowtype;
  v_org private.organizations%rowtype;
  v_workspace private.workspaces%rowtype;
  v_now timestamptz:=clock_timestamp();
BEGIN
  IF v_actor IS NULL OR p_grant_id IS NULL OR p_decision IS NULL
     OR p_decision NOT IN ('APPROVED','REJECTED')
     OR p_reason IS NULL OR length(btrim(p_reason))=0 OR length(p_reason)>1000 THEN RETURN false; END IF;
  SELECT g.* INTO v_hint FROM private.file_mutation_approval_grants g WHERE g.grant_id=p_grant_id;
  IF NOT FOUND OR v_hint.executor_user_id=v_actor OR v_hint.requester_user_id=v_actor THEN RETURN false; END IF;

  SELECT o.* INTO v_org FROM private.organizations o
   WHERE o.organization_id=v_hint.organization_id FOR SHARE;
  IF NOT FOUND OR v_org.status<>'ACTIVE' THEN RETURN false; END IF;
  SELECT w.* INTO v_workspace FROM private.workspaces w
   WHERE w.organization_id=v_hint.organization_id AND w.workspace_id=v_hint.workspace_id FOR SHARE;
  IF NOT FOUND OR v_workspace.status<>'ACTIVE' THEN RETURN false; END IF;
  SELECT r.* INTO v_request FROM private.execution_requests r
   WHERE r.request_id=v_hint.request_id FOR SHARE;
  IF NOT FOUND OR v_request.status<>'READY' OR v_request.approval_status<>'APPROVED'
     OR v_request.executor_user_id<>v_hint.executor_user_id
     OR NOT public.happy_has_active_tenant_scope(v_hint.organization_id,v_hint.workspace_id) THEN RETURN false; END IF;

  -- Keep the same identity lock order as consume: organization membership rows,
  -- then workspace membership rows, each ordered by user UUID.
  PERFORM 1 FROM private.organization_memberships om
   WHERE om.organization_id=v_hint.organization_id
     AND om.user_id IN (v_hint.executor_user_id,v_actor)
   ORDER BY om.user_id FOR SHARE;
  PERFORM 1 FROM private.workspace_memberships wm
   WHERE wm.organization_id=v_hint.organization_id AND wm.workspace_id=v_hint.workspace_id
     AND wm.user_id IN (v_hint.executor_user_id,v_actor)
   ORDER BY wm.user_id FOR SHARE;
  IF NOT EXISTS (SELECT 1 FROM private.organization_memberships om
    WHERE om.organization_id=v_hint.organization_id AND om.user_id=v_hint.executor_user_id AND om.status='ACTIVE')
     OR NOT EXISTS (SELECT 1 FROM private.workspace_memberships wm
    WHERE wm.organization_id=v_hint.organization_id AND wm.workspace_id=v_hint.workspace_id
      AND wm.user_id=v_hint.executor_user_id AND wm.status='ACTIVE')
     OR NOT EXISTS (SELECT 1 FROM private.organization_memberships om
    WHERE om.organization_id=v_hint.organization_id AND om.user_id=v_actor
      AND om.status='ACTIVE' AND om.role='FOUNDER')
     OR NOT EXISTS (SELECT 1 FROM private.workspace_memberships wm
    WHERE wm.organization_id=v_hint.organization_id AND wm.workspace_id=v_hint.workspace_id
      AND wm.user_id=v_actor AND wm.status='ACTIVE') THEN RETURN false; END IF;

  SELECT g.* INTO v_grant FROM private.file_mutation_approval_grants g
   WHERE g.grant_id=p_grant_id FOR UPDATE;
  IF NOT FOUND OR v_grant.status<>'PENDING' OR v_grant.expires_at<=v_now
     OR v_grant.request_id<>v_request.request_id
     OR v_grant.executor_user_id<>v_request.executor_user_id
     OR v_grant.requester_user_id=v_actor THEN RETURN false; END IF;

  UPDATE private.file_mutation_approval_grants
     SET status=p_decision,approver_user_id=v_actor,decided_by=v_actor,
         decided_at=v_now,decision_reason=btrim(p_reason),updated_at=v_now
   WHERE grant_id=p_grant_id AND status='PENDING';
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO private.file_mutation_approval_events(grant_id,actor_user_id,event_type,reason,occurred_at)
  VALUES (p_grant_id,v_actor,p_decision,btrim(p_reason),v_now);
  RETURN true;
END;
$decision$;

CREATE OR REPLACE FUNCTION public.revoke_authenticated_file_mutation_approval_grant(
  p_grant_id uuid,p_reason text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $revoke$
DECLARE
  v_actor uuid:=private.happy_current_authenticated_user_id();
  v_hint private.file_mutation_approval_grants%rowtype;
  v_grant private.file_mutation_approval_grants%rowtype;
  v_now timestamptz:=clock_timestamp();
BEGIN
  IF v_actor IS NULL OR p_grant_id IS NULL OR p_reason IS NULL
     OR length(btrim(p_reason))=0 OR length(p_reason)>1000 THEN RETURN false; END IF;
  SELECT g.* INTO v_hint FROM private.file_mutation_approval_grants g WHERE g.grant_id=p_grant_id;
  IF NOT FOUND OR (v_hint.executor_user_id<>v_actor AND v_hint.approver_user_id IS DISTINCT FROM v_actor) THEN RETURN false; END IF;
  IF NOT public.happy_has_active_tenant_scope(v_hint.organization_id,v_hint.workspace_id) THEN RETURN false; END IF;
  SELECT g.* INTO v_grant FROM private.file_mutation_approval_grants g WHERE g.grant_id=p_grant_id FOR UPDATE;
  IF NOT FOUND OR v_grant.status NOT IN ('PENDING','APPROVED') THEN RETURN false; END IF;
  UPDATE private.file_mutation_approval_grants
     SET status='REVOKED',decided_by=v_actor,decided_at=v_now,
         decision_reason=btrim(p_reason),updated_at=v_now
   WHERE grant_id=p_grant_id AND status IN ('PENDING','APPROVED');
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO private.file_mutation_approval_events(grant_id,actor_user_id,event_type,reason,occurred_at)
  VALUES (p_grant_id,v_actor,'REVOKED',btrim(p_reason),v_now);
  RETURN true;
END;
$revoke$;

-- Executor-only exact lookup. The digest is recomputed from persisted input;
-- a caller cannot turn a changed request payload into an approved grant.
CREATE OR REPLACE FUNCTION public.resolve_authenticated_file_mutation_approval_grant(
  p_organization_id uuid,p_workspace_id uuid,p_request_id text,p_task_id text,
  p_mission_id text,p_requester_user_id uuid,p_target_entity_id text,
  p_operation text,p_source_path text,p_destination_path text,p_operation_digest text
)
RETURNS TABLE(
  grant_id uuid,request_id text,task_id text,mission_id text,requester_user_id uuid,
  executor_user_id uuid,approver_user_id uuid,organization_id uuid,workspace_id uuid,
  target_entity_type text,target_entity_id text,operation text,source_path text,
  destination_path text,operation_digest text,required_role text,status text,
  expires_at timestamptz,consumed_at timestamptz
)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog
AS $lookup$
SELECT g.grant_id,g.request_id,g.task_id,g.mission_id,g.requester_user_id,g.executor_user_id,
       g.approver_user_id,g.organization_id,g.workspace_id,g.target_entity_type,g.target_entity_id,
       g.operation,g.source_path,g.destination_path,g.operation_digest,g.required_role,g.status,
       g.expires_at,g.consumed_at
FROM private.file_mutation_approval_grants g
JOIN private.execution_requests r ON r.request_id=g.request_id
WHERE private.happy_current_authenticated_user_id() IS NOT NULL
  AND g.executor_user_id=private.happy_current_authenticated_user_id()
  AND r.executor_user_id=g.executor_user_id AND r.requester_user_id=g.requester_user_id
  AND r.status='READY' AND r.approval_status='APPROVED' AND r.capability='FILE'
  AND public.happy_has_active_tenant_scope(g.organization_id,g.workspace_id)
  AND g.organization_id=p_organization_id AND g.workspace_id=p_workspace_id
  AND g.request_id=p_request_id AND g.task_id=p_task_id AND g.mission_id=p_mission_id
  AND g.requester_user_id=p_requester_user_id AND g.target_entity_type='FILE'
  AND g.target_entity_id=p_target_entity_id AND g.operation=p_operation
  AND g.source_path=p_source_path AND g.destination_path IS NOT DISTINCT FROM p_destination_path
  AND g.operation_digest=p_operation_digest AND g.status='APPROVED'
  AND g.approver_user_id IS NOT NULL AND g.decided_at IS NOT NULL
  AND g.consumed_at IS NULL AND g.expires_at>clock_timestamp()
  AND g.operation_digest=private.happy_file_mutation_operation_digest_v2(
    r.request_id,r.action,r.task_id,r.mission_id,r.capability,
    coalesce(private.happy_file_mutation_operation_input(r.input)->>'operation',
             private.happy_file_mutation_operation_input(r.input)->>'action'),
    private.happy_file_mutation_operation_input(r.input)->>'path',
    private.happy_file_mutation_operation_input(r.input)->>'destinationPath',
    private.happy_file_mutation_operation_input(r.input)->>'content',
    private.happy_file_mutation_operation_input(r.input)->>'expectedPreviousContentHash',
    r.target_reference->>'entityType',r.target_reference->>'entityId'
  );
$lookup$;

CREATE OR REPLACE FUNCTION public.resolve_authenticated_file_mutation_approver_membership(
  p_grant_id uuid,p_organization_id uuid,p_workspace_id uuid
)
RETURNS TABLE(approver_user_id uuid,organization_id uuid,workspace_id uuid,organization_role text,workspace_role text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog
AS $approver$
SELECT g.approver_user_id,g.organization_id,g.workspace_id,om.role,wm.role
FROM private.file_mutation_approval_grants g
JOIN private.execution_requests r ON r.request_id=g.request_id
JOIN private.organization_memberships om ON om.organization_id=g.organization_id
  AND om.user_id=g.approver_user_id AND om.status='ACTIVE'
JOIN private.workspace_memberships wm ON wm.organization_id=g.organization_id
  AND wm.workspace_id=g.workspace_id AND wm.user_id=g.approver_user_id AND wm.status='ACTIVE'
WHERE private.happy_current_authenticated_user_id() IS NOT NULL
  AND g.executor_user_id=private.happy_current_authenticated_user_id()
  AND r.executor_user_id=g.executor_user_id AND r.status='READY' AND r.approval_status='APPROVED'
  AND g.grant_id=p_grant_id AND g.organization_id=p_organization_id AND g.workspace_id=p_workspace_id
  AND g.status='APPROVED' AND g.approver_user_id IS NOT NULL
  AND g.approver_user_id<>g.requester_user_id AND g.approver_user_id<>g.executor_user_id
  AND g.expires_at>clock_timestamp() AND om.role='FOUNDER'
  AND public.happy_has_active_tenant_scope(g.organization_id,g.workspace_id);
$approver$;

-- Atomic one-shot consume: lock order organization -> workspace -> request ->
-- memberships (UUID order) -> grant. Revalidate both principals and recompute
-- the persisted V2 operation digest inside this transaction.
CREATE OR REPLACE FUNCTION public.consume_file_mutation_approval_grant(
  p_grant_id uuid,p_organization_id uuid,p_workspace_id uuid,p_request_id text,
  p_task_id text,p_mission_id text,p_target_entity_id text,p_operation text,
  p_source_path text,p_destination_path text,p_operation_digest text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
AS $consume$
DECLARE
  v_executor uuid:=private.happy_current_authenticated_user_id();
  v_hint private.file_mutation_approval_grants%rowtype;
  v_grant private.file_mutation_approval_grants%rowtype;
  v_request private.execution_requests%rowtype;
  v_org private.organizations%rowtype;
  v_workspace private.workspaces%rowtype;
  v_operation jsonb;
  v_digest text;
  v_approver_org_role text;
  v_now timestamptz:=clock_timestamp();
BEGIN
  IF v_executor IS NULL OR p_grant_id IS NULL OR p_organization_id IS NULL
     OR p_workspace_id IS NULL OR p_request_id IS NULL OR p_task_id IS NULL
     OR p_mission_id IS NULL OR p_target_entity_id IS NULL OR p_operation IS NULL
     OR p_source_path IS NULL OR p_operation_digest IS NULL
     OR length(p_operation_digest)<>64 OR p_operation_digest !~ '^[0-9a-f]{64}' THEN RETURN false; END IF;
  SELECT g.* INTO v_hint FROM private.file_mutation_approval_grants g
   WHERE g.grant_id=p_grant_id AND g.organization_id=p_organization_id AND g.workspace_id=p_workspace_id;
  IF NOT FOUND OR v_hint.executor_user_id<>v_executor OR v_hint.approver_user_id IS NULL THEN RETURN false; END IF;

  SELECT o.* INTO v_org FROM private.organizations o WHERE o.organization_id=p_organization_id FOR SHARE;
  IF NOT FOUND OR v_org.status<>'ACTIVE' THEN RETURN false; END IF;
  SELECT w.* INTO v_workspace FROM private.workspaces w
   WHERE w.organization_id=p_organization_id AND w.workspace_id=p_workspace_id FOR SHARE;
  IF NOT FOUND OR v_workspace.status<>'ACTIVE' THEN RETURN false; END IF;
  SELECT r.* INTO v_request FROM private.execution_requests r
   WHERE r.request_id=p_request_id FOR SHARE;
  IF NOT FOUND OR v_request.status<>'READY' OR v_request.approval_status<>'APPROVED'
     OR v_request.capability<>'FILE' OR v_request.executor_user_id<>v_executor
     OR v_request.requester_user_id<>v_executor
     OR v_request.organization_id<>p_organization_id OR v_request.workspace_id<>p_workspace_id
     OR v_request.task_id<>p_task_id OR v_request.mission_id<>p_mission_id
     OR NOT public.happy_has_active_tenant_scope(p_organization_id,p_workspace_id) THEN RETURN false; END IF;

  -- Lock executor and approver memberships in deterministic UUID order.
  PERFORM 1 FROM private.organization_memberships om
   WHERE om.organization_id=p_organization_id AND om.user_id IN (v_executor,v_hint.approver_user_id)
   ORDER BY om.user_id FOR SHARE;
  PERFORM 1 FROM private.workspace_memberships wm
   WHERE wm.organization_id=p_organization_id AND wm.workspace_id=p_workspace_id
     AND wm.user_id IN (v_executor,v_hint.approver_user_id)
   ORDER BY wm.user_id FOR SHARE;

  IF NOT EXISTS (SELECT 1 FROM private.organization_memberships om
    WHERE om.organization_id=p_organization_id AND om.user_id=v_executor AND om.status='ACTIVE')
     OR NOT EXISTS (SELECT 1 FROM private.workspace_memberships wm
    WHERE wm.organization_id=p_organization_id AND wm.workspace_id=p_workspace_id
      AND wm.user_id=v_executor AND wm.status='ACTIVE') THEN RETURN false; END IF;

  SELECT om.role INTO v_approver_org_role
  FROM private.organization_memberships om
  JOIN private.workspace_memberships wm ON wm.organization_id=om.organization_id
    AND wm.workspace_id=p_workspace_id AND wm.user_id=om.user_id AND wm.status='ACTIVE'
  WHERE om.organization_id=p_organization_id AND om.user_id=v_hint.approver_user_id
    AND om.status='ACTIVE';
  IF v_approver_org_role IS DISTINCT FROM 'FOUNDER' THEN RETURN false; END IF;

  v_operation:=private.happy_file_mutation_operation_input(v_request.input);
  IF v_operation IS NULL
     OR coalesce(v_operation->>'operation',v_operation->>'action') IS DISTINCT FROM p_operation
     OR v_operation->>'path' IS DISTINCT FROM p_source_path
     OR v_operation->>'destinationPath' IS DISTINCT FROM p_destination_path
     OR v_request.target_reference->>'entityType' IS DISTINCT FROM 'FILE'
     OR v_request.target_reference->>'entityId' IS DISTINCT FROM p_target_entity_id THEN RETURN false; END IF;

  v_digest:=private.happy_file_mutation_operation_digest_v2(
    v_request.request_id,v_request.action,v_request.task_id,v_request.mission_id,
    v_request.capability,p_operation,p_source_path,p_destination_path,
    v_operation->>'content',v_operation->>'expectedPreviousContentHash',
    v_request.target_reference->>'entityType',v_request.target_reference->>'entityId'
  );
  IF v_digest IS DISTINCT FROM p_operation_digest THEN RETURN false; END IF;

  SELECT g.* INTO v_grant FROM private.file_mutation_approval_grants g
   WHERE g.grant_id=p_grant_id FOR UPDATE;
  IF NOT FOUND OR v_grant.status<>'APPROVED' OR v_grant.consumed_at IS NOT NULL
     OR v_grant.expires_at<=v_now OR v_grant.decided_at IS NULL
     OR v_grant.request_id<>p_request_id OR v_grant.task_id<>p_task_id
     OR v_grant.mission_id<>p_mission_id OR v_grant.requester_user_id<>v_request.requester_user_id
     OR v_grant.executor_user_id<>v_executor OR v_grant.approver_user_id<>v_hint.approver_user_id
     OR v_grant.target_entity_type<>'FILE' OR v_grant.target_entity_id<>p_target_entity_id
     OR v_grant.operation<>p_operation OR v_grant.source_path<>p_source_path
     OR v_grant.destination_path IS DISTINCT FROM p_destination_path
     OR v_grant.operation_digest IS DISTINCT FROM v_digest
     OR v_grant.required_role<>'FOUNDER' THEN RETURN false; END IF;

  UPDATE private.file_mutation_approval_grants
     SET status='CONSUMED',consumed_at=v_now,updated_at=v_now
   WHERE grant_id=p_grant_id AND status='APPROVED' AND consumed_at IS NULL AND expires_at>v_now;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO private.file_mutation_approval_events(grant_id,actor_user_id,event_type,reason,occurred_at)
  VALUES (p_grant_id,v_executor,'CONSUMED','One-shot FILE mutation authorization consumed',v_now);
  RETURN true;
END;
$consume$;

-- All lifecycle RPCs share the one narrowly privileged NOLOGIN owner.
GRANT CREATE ON SCHEMA private,public TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
REVOKE CREATE ON SCHEMA private,public FROM happy_file_grant_lifecycle_rpc_owner;

REVOKE ALL ON FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) TO authenticated;
REVOKE ALL ON FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) TO authenticated;
REVOKE ALL ON FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) TO authenticated;
REVOKE ALL ON FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) TO authenticated;
REVOKE ALL ON FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) TO authenticated;

DO $assert$
DECLARE v_bad text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname='happy_file_grant_lifecycle_rpc_owner'
      AND NOT rolcanlogin AND NOT rolinherit AND NOT rolsuper AND NOT rolcreatedb
      AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
  ) THEN RAISE EXCEPTION 'FILE lifecycle owner role is not NOLOGIN/NOBYPASSRLS'; END IF;

  IF has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_grants','DELETE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_events','UPDATE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_events','DELETE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.execution_requests','UPDATE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.execution_requests','DELETE') THEN
    RAISE EXCEPTION 'FILE lifecycle owner has unexpected destructive privileges';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO v_bad
  FROM pg_catalog.pg_proc p WHERE p.oid='public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)'::regprocedure;
  IF v_bad<>'happy_file_grant_lifecycle_rpc_owner' THEN RAISE EXCEPTION 'Consume RPC owner mismatch'; END IF;

  IF NOT has_function_privilege('authenticated','public.create_authenticated_file_mutation_approval_grant(text,integer)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.decide_authenticated_file_mutation_approval_grant(uuid,text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.revoke_authenticated_file_mutation_approval_grant(uuid,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated FILE lifecycle RPC grants are incomplete';
  END IF;
  IF has_function_privilege('anon','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE')
     OR has_function_privilege('service_role','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'FILE consume RPC is exposed to forbidden API roles';
  END IF;
END
$assert$;

COMMIT;
 THEN RETURN false; END IF;
  SELECT g.* INTO v_hint FROM private.file_mutation_approval_grants g
   WHERE g.grant_id=p_grant_id AND g.organization_id=p_organization_id AND g.workspace_id=p_workspace_id;
  IF NOT FOUND OR v_hint.executor_user_id<>v_executor OR v_hint.approver_user_id IS NULL THEN RETURN false; END IF;

  SELECT o.* INTO v_org FROM private.organizations o WHERE o.organization_id=p_organization_id FOR SHARE;
  IF NOT FOUND OR v_org.status<>'ACTIVE' THEN RETURN false; END IF;
  SELECT w.* INTO v_workspace FROM private.workspaces w
   WHERE w.organization_id=p_organization_id AND w.workspace_id=p_workspace_id FOR SHARE;
  IF NOT FOUND OR v_workspace.status<>'ACTIVE' THEN RETURN false; END IF;
  SELECT r.* INTO v_request FROM private.execution_requests r
   WHERE r.request_id=p_request_id FOR SHARE;
  IF NOT FOUND OR v_request.status<>'READY' OR v_request.approval_status<>'APPROVED'
     OR v_request.capability<>'FILE' OR v_request.executor_user_id<>v_executor
     OR v_request.requester_user_id<>v_executor
     OR v_request.organization_id<>p_organization_id OR v_request.workspace_id<>p_workspace_id
     OR v_request.task_id<>p_task_id OR v_request.mission_id<>p_mission_id
     OR NOT public.happy_has_active_tenant_scope(p_organization_id,p_workspace_id) THEN RETURN false; END IF;

  -- Lock executor and approver memberships in deterministic UUID order.
  PERFORM 1 FROM private.organization_memberships om
   WHERE om.organization_id=p_organization_id AND om.user_id IN (v_executor,v_hint.approver_user_id)
   ORDER BY om.user_id FOR SHARE;
  PERFORM 1 FROM private.workspace_memberships wm
   WHERE wm.organization_id=p_organization_id AND wm.workspace_id=p_workspace_id
     AND wm.user_id IN (v_executor,v_hint.approver_user_id)
   ORDER BY wm.user_id FOR SHARE;

  IF NOT EXISTS (SELECT 1 FROM private.organization_memberships om
    WHERE om.organization_id=p_organization_id AND om.user_id=v_executor AND om.status='ACTIVE')
     OR NOT EXISTS (SELECT 1 FROM private.workspace_memberships wm
    WHERE wm.organization_id=p_organization_id AND wm.workspace_id=p_workspace_id
      AND wm.user_id=v_executor AND wm.status='ACTIVE') THEN RETURN false; END IF;

  SELECT om.role INTO v_approver_org_role
  FROM private.organization_memberships om
  JOIN private.workspace_memberships wm ON wm.organization_id=om.organization_id
    AND wm.workspace_id=p_workspace_id AND wm.user_id=om.user_id AND wm.status='ACTIVE'
  WHERE om.organization_id=p_organization_id AND om.user_id=v_hint.approver_user_id
    AND om.status='ACTIVE';
  IF v_approver_org_role IS DISTINCT FROM 'FOUNDER' THEN RETURN false; END IF;

  v_operation:=private.happy_file_mutation_operation_input(v_request.input);
  IF v_operation IS NULL
     OR coalesce(v_operation->>'operation',v_operation->>'action') IS DISTINCT FROM p_operation
     OR v_operation->>'path' IS DISTINCT FROM p_source_path
     OR v_operation->>'destinationPath' IS DISTINCT FROM p_destination_path
     OR v_request.target_reference->>'entityType' IS DISTINCT FROM 'FILE'
     OR v_request.target_reference->>'entityId' IS DISTINCT FROM p_target_entity_id THEN RETURN false; END IF;

  v_digest:=private.happy_file_mutation_operation_digest_v2(
    v_request.request_id,v_request.action,v_request.task_id,v_request.mission_id,
    v_request.capability,p_operation,p_source_path,p_destination_path,
    v_operation->>'content',v_operation->>'expectedPreviousContentHash',
    v_request.target_reference->>'entityType',v_request.target_reference->>'entityId'
  );
  IF v_digest IS DISTINCT FROM p_operation_digest THEN RETURN false; END IF;

  SELECT g.* INTO v_grant FROM private.file_mutation_approval_grants g
   WHERE g.grant_id=p_grant_id FOR UPDATE;
  IF NOT FOUND OR v_grant.status<>'APPROVED' OR v_grant.consumed_at IS NOT NULL
     OR v_grant.expires_at<=v_now OR v_grant.decided_at IS NULL
     OR v_grant.request_id<>p_request_id OR v_grant.task_id<>p_task_id
     OR v_grant.mission_id<>p_mission_id OR v_grant.requester_user_id<>v_request.requester_user_id
     OR v_grant.executor_user_id<>v_executor OR v_grant.approver_user_id<>v_hint.approver_user_id
     OR v_grant.target_entity_type<>'FILE' OR v_grant.target_entity_id<>p_target_entity_id
     OR v_grant.operation<>p_operation OR v_grant.source_path<>p_source_path
     OR v_grant.destination_path IS DISTINCT FROM p_destination_path
     OR v_grant.operation_digest IS DISTINCT FROM v_digest
     OR v_grant.required_role<>'FOUNDER' THEN RETURN false; END IF;

  UPDATE private.file_mutation_approval_grants
     SET status='CONSUMED',consumed_at=v_now,updated_at=v_now
   WHERE grant_id=p_grant_id AND status='APPROVED' AND consumed_at IS NULL AND expires_at>v_now;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO private.file_mutation_approval_events(grant_id,actor_user_id,event_type,reason,occurred_at)
  VALUES (p_grant_id,v_executor,'CONSUMED','One-shot FILE mutation authorization consumed',v_now);
  RETURN true;
END;
$consume$;

-- All lifecycle RPCs share the one narrowly privileged NOLOGIN owner.
GRANT CREATE ON SCHEMA private,public TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
REVOKE CREATE ON SCHEMA private,public FROM happy_file_grant_lifecycle_rpc_owner;

REVOKE ALL ON FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) TO authenticated;
REVOKE ALL ON FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) TO authenticated;
REVOKE ALL ON FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) TO authenticated;
REVOKE ALL ON FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) TO authenticated;
REVOKE ALL ON FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) TO authenticated;

DO $assert$
DECLARE v_bad text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname='happy_file_grant_lifecycle_rpc_owner'
      AND NOT rolcanlogin AND NOT rolinherit AND NOT rolsuper AND NOT rolcreatedb
      AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
  ) THEN RAISE EXCEPTION 'FILE lifecycle owner role is not NOLOGIN/NOBYPASSRLS'; END IF;

  IF has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_grants','DELETE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_events','UPDATE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_events','DELETE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.execution_requests','UPDATE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.execution_requests','DELETE') THEN
    RAISE EXCEPTION 'FILE lifecycle owner has unexpected destructive privileges';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO v_bad
  FROM pg_catalog.pg_proc p WHERE p.oid='public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)'::regprocedure;
  IF v_bad<>'happy_file_grant_lifecycle_rpc_owner' THEN RAISE EXCEPTION 'Consume RPC owner mismatch'; END IF;

  IF NOT has_function_privilege('authenticated','public.create_authenticated_file_mutation_approval_grant(text,integer)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.decide_authenticated_file_mutation_approval_grant(uuid,text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.revoke_authenticated_file_mutation_approval_grant(uuid,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated FILE lifecycle RPC grants are incomplete';
  END IF;
  IF has_function_privilege('anon','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE')
     OR has_function_privilege('service_role','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'FILE consume RPC is exposed to forbidden API roles';
  END IF;
END
$assert$;

COMMIT;
 THEN RETURN false; END IF;
  SELECT g.* INTO v_hint FROM private.file_mutation_approval_grants g
   WHERE g.grant_id=p_grant_id AND g.organization_id=p_organization_id AND g.workspace_id=p_workspace_id;
  IF NOT FOUND OR v_hint.executor_user_id<>v_executor OR v_hint.approver_user_id IS NULL THEN RETURN false; END IF;

  SELECT o.* INTO v_org FROM private.organizations o WHERE o.organization_id=p_organization_id FOR SHARE;
  IF NOT FOUND OR v_org.status<>'ACTIVE' THEN RETURN false; END IF;
  SELECT w.* INTO v_workspace FROM private.workspaces w
   WHERE w.organization_id=p_organization_id AND w.workspace_id=p_workspace_id FOR SHARE;
  IF NOT FOUND OR v_workspace.status<>'ACTIVE' THEN RETURN false; END IF;
  SELECT r.* INTO v_request FROM private.execution_requests r
   WHERE r.request_id=p_request_id FOR SHARE;
  IF NOT FOUND OR v_request.status<>'READY' OR v_request.approval_status<>'APPROVED'
     OR v_request.capability<>'FILE' OR v_request.executor_user_id<>v_executor
     OR v_request.requester_user_id<>v_executor
     OR v_request.organization_id<>p_organization_id OR v_request.workspace_id<>p_workspace_id
     OR v_request.task_id<>p_task_id OR v_request.mission_id<>p_mission_id
     OR NOT public.happy_has_active_tenant_scope(p_organization_id,p_workspace_id) THEN RETURN false; END IF;

  -- Lock executor and approver memberships in deterministic UUID order.
  PERFORM 1 FROM private.organization_memberships om
   WHERE om.organization_id=p_organization_id AND om.user_id IN (v_executor,v_hint.approver_user_id)
   ORDER BY om.user_id FOR SHARE;
  PERFORM 1 FROM private.workspace_memberships wm
   WHERE wm.organization_id=p_organization_id AND wm.workspace_id=p_workspace_id
     AND wm.user_id IN (v_executor,v_hint.approver_user_id)
   ORDER BY wm.user_id FOR SHARE;

  IF NOT EXISTS (SELECT 1 FROM private.organization_memberships om
    WHERE om.organization_id=p_organization_id AND om.user_id=v_executor AND om.status='ACTIVE')
     OR NOT EXISTS (SELECT 1 FROM private.workspace_memberships wm
    WHERE wm.organization_id=p_organization_id AND wm.workspace_id=p_workspace_id
      AND wm.user_id=v_executor AND wm.status='ACTIVE') THEN RETURN false; END IF;

  SELECT om.role INTO v_approver_org_role
  FROM private.organization_memberships om
  JOIN private.workspace_memberships wm ON wm.organization_id=om.organization_id
    AND wm.workspace_id=p_workspace_id AND wm.user_id=om.user_id AND wm.status='ACTIVE'
  WHERE om.organization_id=p_organization_id AND om.user_id=v_hint.approver_user_id
    AND om.status='ACTIVE';
  IF v_approver_org_role IS DISTINCT FROM 'FOUNDER' THEN RETURN false; END IF;

  v_operation:=private.happy_file_mutation_operation_input(v_request.input);
  IF v_operation IS NULL
     OR coalesce(v_operation->>'operation',v_operation->>'action') IS DISTINCT FROM p_operation
     OR v_operation->>'path' IS DISTINCT FROM p_source_path
     OR v_operation->>'destinationPath' IS DISTINCT FROM p_destination_path
     OR v_request.target_reference->>'entityType' IS DISTINCT FROM 'FILE'
     OR v_request.target_reference->>'entityId' IS DISTINCT FROM p_target_entity_id THEN RETURN false; END IF;

  v_digest:=private.happy_file_mutation_operation_digest_v2(
    v_request.request_id,v_request.action,v_request.task_id,v_request.mission_id,
    v_request.capability,p_operation,p_source_path,p_destination_path,
    v_operation->>'content',v_operation->>'expectedPreviousContentHash',
    v_request.target_reference->>'entityType',v_request.target_reference->>'entityId'
  );
  IF v_digest IS DISTINCT FROM p_operation_digest THEN RETURN false; END IF;

  SELECT g.* INTO v_grant FROM private.file_mutation_approval_grants g
   WHERE g.grant_id=p_grant_id FOR UPDATE;
  IF NOT FOUND OR v_grant.status<>'APPROVED' OR v_grant.consumed_at IS NOT NULL
     OR v_grant.expires_at<=v_now OR v_grant.decided_at IS NULL
     OR v_grant.request_id<>p_request_id OR v_grant.task_id<>p_task_id
     OR v_grant.mission_id<>p_mission_id OR v_grant.requester_user_id<>v_request.requester_user_id
     OR v_grant.executor_user_id<>v_executor OR v_grant.approver_user_id<>v_hint.approver_user_id
     OR v_grant.target_entity_type<>'FILE' OR v_grant.target_entity_id<>p_target_entity_id
     OR v_grant.operation<>p_operation OR v_grant.source_path<>p_source_path
     OR v_grant.destination_path IS DISTINCT FROM p_destination_path
     OR v_grant.operation_digest IS DISTINCT FROM v_digest
     OR v_grant.required_role<>'FOUNDER' THEN RETURN false; END IF;

  UPDATE private.file_mutation_approval_grants
     SET status='CONSUMED',consumed_at=v_now,updated_at=v_now
   WHERE grant_id=p_grant_id AND status='APPROVED' AND consumed_at IS NULL AND expires_at>v_now;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO private.file_mutation_approval_events(grant_id,actor_user_id,event_type,reason,occurred_at)
  VALUES (p_grant_id,v_executor,'CONSUMED','One-shot FILE mutation authorization consumed',v_now);
  RETURN true;
END;
$consume$;

-- All lifecycle RPCs share the one narrowly privileged NOLOGIN owner.
GRANT CREATE ON SCHEMA private,public TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
REVOKE CREATE ON SCHEMA private,public FROM happy_file_grant_lifecycle_rpc_owner;

REVOKE ALL ON FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) TO authenticated;
REVOKE ALL ON FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) TO authenticated;
REVOKE ALL ON FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) TO authenticated;
REVOKE ALL ON FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) TO authenticated;
REVOKE ALL ON FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) TO authenticated;

DO $assert$
DECLARE v_bad text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname='happy_file_grant_lifecycle_rpc_owner'
      AND NOT rolcanlogin AND NOT rolinherit AND NOT rolsuper AND NOT rolcreatedb
      AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
  ) THEN RAISE EXCEPTION 'FILE lifecycle owner role is not NOLOGIN/NOBYPASSRLS'; END IF;

  IF has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_grants','DELETE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_events','UPDATE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_events','DELETE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.execution_requests','UPDATE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.execution_requests','DELETE') THEN
    RAISE EXCEPTION 'FILE lifecycle owner has unexpected destructive privileges';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO v_bad
  FROM pg_catalog.pg_proc p WHERE p.oid='public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)'::regprocedure;
  IF v_bad<>'happy_file_grant_lifecycle_rpc_owner' THEN RAISE EXCEPTION 'Consume RPC owner mismatch'; END IF;

  IF NOT has_function_privilege('authenticated','public.create_authenticated_file_mutation_approval_grant(text,integer)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.decide_authenticated_file_mutation_approval_grant(uuid,text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.revoke_authenticated_file_mutation_approval_grant(uuid,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated FILE lifecycle RPC grants are incomplete';
  END IF;
  IF has_function_privilege('anon','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE')
     OR has_function_privilege('service_role','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'FILE consume RPC is exposed to forbidden API roles';
  END IF;
END
$assert$;

COMMIT;
 THEN RETURN false; END IF;
  SELECT g.* INTO v_hint FROM private.file_mutation_approval_grants g
   WHERE g.grant_id=p_grant_id AND g.organization_id=p_organization_id AND g.workspace_id=p_workspace_id;
  IF NOT FOUND OR v_hint.executor_user_id<>v_executor OR v_hint.approver_user_id IS NULL THEN RETURN false; END IF;

  SELECT o.* INTO v_org FROM private.organizations o WHERE o.organization_id=p_organization_id FOR SHARE;
  IF NOT FOUND OR v_org.status<>'ACTIVE' THEN RETURN false; END IF;
  SELECT w.* INTO v_workspace FROM private.workspaces w
   WHERE w.organization_id=p_organization_id AND w.workspace_id=p_workspace_id FOR SHARE;
  IF NOT FOUND OR v_workspace.status<>'ACTIVE' THEN RETURN false; END IF;
  SELECT r.* INTO v_request FROM private.execution_requests r
   WHERE r.request_id=p_request_id FOR SHARE;
  IF NOT FOUND OR v_request.status<>'READY' OR v_request.approval_status<>'APPROVED'
     OR v_request.capability<>'FILE' OR v_request.executor_user_id<>v_executor
     OR v_request.requester_user_id<>v_executor
     OR v_request.organization_id<>p_organization_id OR v_request.workspace_id<>p_workspace_id
     OR v_request.task_id<>p_task_id OR v_request.mission_id<>p_mission_id
     OR NOT public.happy_has_active_tenant_scope(p_organization_id,p_workspace_id) THEN RETURN false; END IF;

  -- Lock executor and approver memberships in deterministic UUID order.
  PERFORM 1 FROM private.organization_memberships om
   WHERE om.organization_id=p_organization_id AND om.user_id IN (v_executor,v_hint.approver_user_id)
   ORDER BY om.user_id FOR SHARE;
  PERFORM 1 FROM private.workspace_memberships wm
   WHERE wm.organization_id=p_organization_id AND wm.workspace_id=p_workspace_id
     AND wm.user_id IN (v_executor,v_hint.approver_user_id)
   ORDER BY wm.user_id FOR SHARE;

  IF NOT EXISTS (SELECT 1 FROM private.organization_memberships om
    WHERE om.organization_id=p_organization_id AND om.user_id=v_executor AND om.status='ACTIVE')
     OR NOT EXISTS (SELECT 1 FROM private.workspace_memberships wm
    WHERE wm.organization_id=p_organization_id AND wm.workspace_id=p_workspace_id
      AND wm.user_id=v_executor AND wm.status='ACTIVE') THEN RETURN false; END IF;

  SELECT om.role INTO v_approver_org_role
  FROM private.organization_memberships om
  JOIN private.workspace_memberships wm ON wm.organization_id=om.organization_id
    AND wm.workspace_id=p_workspace_id AND wm.user_id=om.user_id AND wm.status='ACTIVE'
  WHERE om.organization_id=p_organization_id AND om.user_id=v_hint.approver_user_id
    AND om.status='ACTIVE';
  IF v_approver_org_role IS DISTINCT FROM 'FOUNDER' THEN RETURN false; END IF;

  v_operation:=private.happy_file_mutation_operation_input(v_request.input);
  IF v_operation IS NULL
     OR coalesce(v_operation->>'operation',v_operation->>'action') IS DISTINCT FROM p_operation
     OR v_operation->>'path' IS DISTINCT FROM p_source_path
     OR v_operation->>'destinationPath' IS DISTINCT FROM p_destination_path
     OR v_request.target_reference->>'entityType' IS DISTINCT FROM 'FILE'
     OR v_request.target_reference->>'entityId' IS DISTINCT FROM p_target_entity_id THEN RETURN false; END IF;

  v_digest:=private.happy_file_mutation_operation_digest_v2(
    v_request.request_id,v_request.action,v_request.task_id,v_request.mission_id,
    v_request.capability,p_operation,p_source_path,p_destination_path,
    v_operation->>'content',v_operation->>'expectedPreviousContentHash',
    v_request.target_reference->>'entityType',v_request.target_reference->>'entityId'
  );
  IF v_digest IS DISTINCT FROM p_operation_digest THEN RETURN false; END IF;

  SELECT g.* INTO v_grant FROM private.file_mutation_approval_grants g
   WHERE g.grant_id=p_grant_id FOR UPDATE;
  IF NOT FOUND OR v_grant.status<>'APPROVED' OR v_grant.consumed_at IS NOT NULL
     OR v_grant.expires_at<=v_now OR v_grant.decided_at IS NULL
     OR v_grant.request_id<>p_request_id OR v_grant.task_id<>p_task_id
     OR v_grant.mission_id<>p_mission_id OR v_grant.requester_user_id<>v_request.requester_user_id
     OR v_grant.executor_user_id<>v_executor OR v_grant.approver_user_id<>v_hint.approver_user_id
     OR v_grant.target_entity_type<>'FILE' OR v_grant.target_entity_id<>p_target_entity_id
     OR v_grant.operation<>p_operation OR v_grant.source_path<>p_source_path
     OR v_grant.destination_path IS DISTINCT FROM p_destination_path
     OR v_grant.operation_digest IS DISTINCT FROM v_digest
     OR v_grant.required_role<>'FOUNDER' THEN RETURN false; END IF;

  UPDATE private.file_mutation_approval_grants
     SET status='CONSUMED',consumed_at=v_now,updated_at=v_now
   WHERE grant_id=p_grant_id AND status='APPROVED' AND consumed_at IS NULL AND expires_at>v_now;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO private.file_mutation_approval_events(grant_id,actor_user_id,event_type,reason,occurred_at)
  VALUES (p_grant_id,v_executor,'CONSUMED','One-shot FILE mutation authorization consumed',v_now);
  RETURN true;
END;
$consume$;

-- All lifecycle RPCs share the one narrowly privileged NOLOGIN owner.
GRANT CREATE ON SCHEMA private,public TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) OWNER TO happy_file_grant_lifecycle_rpc_owner;
ALTER FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) OWNER TO happy_file_grant_lifecycle_rpc_owner;
REVOKE CREATE ON SCHEMA private,public FROM happy_file_grant_lifecycle_rpc_owner;

REVOKE ALL ON FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.create_authenticated_file_mutation_approval_grant(text,integer) TO authenticated;
REVOKE ALL ON FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.decide_authenticated_file_mutation_approval_grant(uuid,text,text) TO authenticated;
REVOKE ALL ON FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.revoke_authenticated_file_mutation_approval_grant(uuid,text) TO authenticated;
REVOKE ALL ON FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text) TO authenticated;
REVOKE ALL ON FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text) TO authenticated;

DO $assert$
DECLARE v_bad text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname='happy_file_grant_lifecycle_rpc_owner'
      AND NOT rolcanlogin AND NOT rolinherit AND NOT rolsuper AND NOT rolcreatedb
      AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
  ) THEN RAISE EXCEPTION 'FILE lifecycle owner role is not NOLOGIN/NOBYPASSRLS'; END IF;

  IF has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_grants','DELETE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_events','UPDATE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.file_mutation_approval_events','DELETE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.execution_requests','UPDATE')
     OR has_table_privilege('happy_file_grant_lifecycle_rpc_owner','private.execution_requests','DELETE') THEN
    RAISE EXCEPTION 'FILE lifecycle owner has unexpected destructive privileges';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO v_bad
  FROM pg_catalog.pg_proc p WHERE p.oid='public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)'::regprocedure;
  IF v_bad<>'happy_file_grant_lifecycle_rpc_owner' THEN RAISE EXCEPTION 'Consume RPC owner mismatch'; END IF;

  IF NOT has_function_privilege('authenticated','public.create_authenticated_file_mutation_approval_grant(text,integer)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.decide_authenticated_file_mutation_approval_grant(uuid,text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.revoke_authenticated_file_mutation_approval_grant(uuid,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated FILE lifecycle RPC grants are incomplete';
  END IF;
  IF has_function_privilege('anon','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE')
     OR has_function_privilege('service_role','public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'FILE consume RPC is exposed to forbidden API roles';
  END IF;
END
$assert$;

COMMIT;
