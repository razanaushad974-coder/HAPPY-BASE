-- HAPPY Model B recovered dispatch outcome.
-- DESIGN CANDIDATE ONLY. Disposable local PostgreSQL 17 only.
-- This transaction accepts results only from the exact current recovered epoch
-- whose one-way provider-start barrier committed under a consumed capability.
-- It does not call or impersonate the legacy lease-owner outcome RPC.
-- The attempt, outbox, task, execution request and mission transition atomically.

begin;

-- Narrow column-level write grant for the recovery-aware outcome transaction.
grant update (outcome_status, outcome, updated_at)
  on private.happy_dispatch_attempts to happy_worker_scheduler_rpc_owner;

create or replace function private.happy_worker_record_recovered_dispatch_outcome(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_recovery_capability text,
  p_status text,
  p_outcome jsonb
)
returns public.happy_execution_dispatch_outbox
language plpgsql
security definer
set search_path = pg_catalog
as $outcome$
declare
  v_actor uuid;
  v_principal_id uuid;
  v_attempt private.happy_dispatch_attempts%rowtype;
  v_cap private.happy_dispatch_recovery_capabilities%rowtype;
  v_epoch private.happy_dispatch_attempt_epochs%rowtype;
  v_digest bytea;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_lease public.happy_mission_task_leases%rowtype;
  v_request private.execution_requests%rowtype;
  v_mission jsonb;
  v_mission_version bigint;
  v_task jsonb;
  v_task_version bigint;
  v_task_status text;
  v_mission_status text;
  v_completed jsonb;
  v_failed jsonb;
  v_blocked jsonb;
  v_total integer;
  v_completed_count integer;
  v_has_running boolean;
  v_has_verifying boolean;
  v_progress integer;
  v_updated_at_iso text;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id,
    'CONTROL'
  );
  if v_actor is null
     or p_outbox_id is null
     or p_recovery_capability is null
     or length(p_recovery_capability) <> 64
     or p_recovery_capability !~ '^[0-9a-f]{64}$'
     or p_status is null
     or p_status not in ('ACKNOWLEDGED','AMBIGUOUS','FAILED','RECONCILIATION_REQUIRED')
     or p_outcome is null
     or jsonb_typeof(p_outcome) is distinct from 'object' then
    raise exception 'INVALID_DISPATCH_OUTCOME' using errcode = '22023';
  end if;

  select principal.worker_principal_id into v_principal_id
    from private.happy_require_worker_principal('CONTROL') principal
   where principal.worker_principal_id = p_worker_principal_id;
  if not found then
    raise exception 'WORKER_PRINCIPAL_SCOPE_MISMATCH' using errcode = '42501';
  end if;
  v_digest := extensions.digest(convert_to(p_recovery_capability,'UTF8'),'sha256');

  -- Discover immutable mission/task selectors without taking the outbox lock.
  -- All mutating paths then lock mission -> task -> lease -> outbox -> request.
  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id
     and o.workspace_id = p_workspace_id
     and o.user_id = v_actor
     and o.outbox_id = p_outbox_id;
  if not found then raise exception 'OUTBOX_NOT_FOUND' using errcode = 'P0002'; end if;

  select r.data, r.version into v_mission, v_mission_version
    from public.happy_tenant_records r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.user_id = v_actor
     and r.entity_type = 'MISSION'
     and r.record_id = v_outbox.mission_id
   for update;
  if not found then raise exception 'MISSION_NOT_FOUND' using errcode = 'P0002'; end if;
  if coalesce(v_mission->>'status','') not in ('RUNNING','VERIFYING') then
    raise exception 'MISSION_NOT_EXECUTABLE' using errcode = '55000';
  end if;

  select r.data, r.version into v_task, v_task_version
    from public.happy_tenant_records r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.user_id = v_actor
     and r.entity_type = 'TASK'
     and r.record_id = v_outbox.task_id
   for update;
  if not found
     or v_task->>'missionId' is distinct from v_outbox.mission_id
     or v_task->>'status' <> 'RUNNING'
     or jsonb_typeof(v_mission->'taskIds') <> 'array'
     or not ((v_mission->'taskIds') ? v_outbox.task_id) then
    raise exception 'TASK_NOT_RUNNING_OR_MISSION_BINDING_MISMATCH' using errcode = '55000';
  end if;

  select * into v_lease
    from public.happy_mission_task_leases l
   where l.organization_id = p_organization_id
     and l.workspace_id = p_workspace_id
     and l.user_id = v_actor
     and l.mission_id = v_outbox.mission_id
     and l.task_id = v_outbox.task_id
   for update;
  if not found
     or v_lease.lease_id <> v_outbox.lease_id
     or v_lease.fencing_token <> v_outbox.fencing_token then
    raise exception 'ORIGINAL_LEASE_OUTBOX_BINDING_MISMATCH' using errcode = '55000';
  end if;

  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id
     and o.workspace_id = p_workspace_id
     and o.user_id = v_actor
     and o.outbox_id = p_outbox_id
   for update;
  if not found or v_outbox.status <> 'DISPATCHED' then
    raise exception 'OUTBOX_OUTCOME_ALREADY_RECORDED_OR_NOT_DISPATCHED' using errcode = '55000';
  end if;

  select * into v_request
    from private.execution_requests r
   where r.request_id = v_outbox.execution_request_id
     and r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.requester_user_id = v_actor
     and r.executor_user_id = v_actor
     and r.mission_id = v_outbox.mission_id
     and r.task_id = v_outbox.task_id
   for update;
  if not found
     or v_request.approval_status <> 'APPROVED'
     or v_request.required_approval_role <> 'FOUNDER'
     or v_request.decided_by is null
     or v_request.decided_by in (v_request.requester_user_id,v_request.executor_user_id)
     or v_request.decided_at is null
     or v_request.requires_approval is distinct from true
     or v_request.risk is distinct from 'HIGH'
     or v_request.idempotency_key is distinct from v_outbox.idempotency_key
     or v_request.status not in ('READY','RUNNING') then
    raise exception 'PERSISTED_APPROVED_EXECUTION_REQUEST_REQUIRED' using errcode = '42501';
  end if;

  -- Recovery outcome lock order continues after the approved request:
  -- current attempt head -> immutable epoch -> capability. The original lease
  -- is only compared to the immutable outbox; its owner/expiry never authorizes
  -- or blocks the replacement worker.
  select * into v_attempt
    from private.happy_dispatch_attempts a
   where a.organization_id=p_organization_id
     and a.workspace_id=p_workspace_id
     and a.user_id=v_actor
     and a.outbox_id=p_outbox_id
   for update;
  if not found
     or v_attempt.provider_started_at is null
     or v_attempt.outcome_status is not null
     or v_attempt.owner_id is distinct from session_user::text then
    raise exception 'RECOVERED_ATTEMPT_NOT_CURRENT_OR_PROVIDER_NOT_STARTED'
      using errcode = '55000';
  end if;

  select * into v_epoch
    from private.happy_dispatch_attempt_epochs e
   where e.organization_id=p_organization_id
     and e.workspace_id=p_workspace_id
     and e.user_id=v_actor
     and e.outbox_id=p_outbox_id
     and e.mission_id=v_outbox.mission_id
     and e.task_id=v_outbox.task_id
     and e.execution_request_id=v_outbox.execution_request_id
     and e.attempt_id=v_attempt.attempt_id
     and e.epoch=v_attempt.epoch
     and e.claim_token=v_attempt.claim_token
     and e.owner_id=v_attempt.owner_id
     and e.original_lease_id=v_outbox.lease_id
     and e.original_fencing_token=v_outbox.fencing_token;
  if not found then
    raise exception 'RECOVERED_ATTEMPT_EPOCH_LEDGER_MISMATCH'
      using errcode = '55000';
  end if;

  select * into v_cap
    from private.happy_dispatch_recovery_capabilities c
   where c.capability_digest=v_digest
     and c.organization_id=p_organization_id
     and c.workspace_id=p_workspace_id
     and c.user_id=v_actor
     and c.worker_principal_id=v_principal_id
     and c.outbox_id=p_outbox_id
     and c.mission_id=v_outbox.mission_id
     and c.task_id=v_outbox.task_id
     and c.execution_request_id=v_outbox.execution_request_id
     and c.recovered_attempt_id=v_attempt.attempt_id
     and c.recovered_epoch=v_attempt.epoch
     and c.recovered_claim_token=v_attempt.claim_token
     and c.recovered_owner_id=v_attempt.owner_id
     and c.original_lease_id=v_outbox.lease_id
     and c.original_fencing_token=v_outbox.fencing_token
   for update;
  if not found
     or v_cap.consumed_at is null
     or v_cap.revoked_at is not null
     or v_attempt.owner_id is distinct from session_user::text then
    raise exception 'RECOVERED_OUTCOME_CAPABILITY_INVALID'
      using errcode = '42501';
  end if;

  if p_outcome->>'provider' is distinct from v_attempt.provider_id then
    raise exception 'RECOVERED_OUTCOME_PROVIDER_BINDING_MISMATCH'
      using errcode = '55000';
  end if;

  update private.happy_dispatch_attempts
     set outcome_status=p_status,
         outcome=p_outcome,
         updated_at=clock_timestamp()
   where organization_id=p_organization_id
     and workspace_id=p_workspace_id
     and user_id=v_actor
     and outbox_id=p_outbox_id
     and attempt_id=v_attempt.attempt_id
     and epoch=v_attempt.epoch
     and claim_token=v_attempt.claim_token
     and owner_id=session_user::text
     and outcome_status is null;
  if not found then
    raise exception 'RECOVERED_ATTEMPT_OUTCOME_ALREADY_RECORDED'
      using errcode = '55000';
  end if;

  update public.happy_execution_dispatch_outbox
     set status = p_status,
         outcome = p_outcome,
         updated_at = clock_timestamp()
   where outbox_id = p_outbox_id
     and status = 'DISPATCHED'
  returning * into v_outbox;
  if not found then
    raise exception 'OUTBOX_OUTCOME_ALREADY_RECORDED_OR_NOT_DISPATCHED' using errcode = '55000';
  end if;

  -- Persist provider outcome into the task/request lifecycle. ACKNOWLEDGED
  -- means VERIFYING, never COMPLETED; only a later verification boundary may
  -- release dependent tasks. Ambiguous results become BLOCKED, not replayable.
  v_task_status := case
    when p_status = 'ACKNOWLEDGED' then 'VERIFYING'
    when p_status = 'FAILED' then 'FAILED'
    else 'BLOCKED'
  end;

  v_updated_at_iso := to_char(
    clock_timestamp() at time zone 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  );

  update public.happy_tenant_records
     set data = jsonb_set(
           jsonb_set(data, '{status}', to_jsonb(v_task_status), false),
           '{updatedAt}', to_jsonb(v_updated_at_iso), false
         ),
         version = version + 1,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and entity_type = 'TASK'
     and record_id = v_outbox.task_id
     and version = v_task_version;
  if not found then raise exception 'TASK_VERSION_CONFLICT' using errcode = '40001'; end if;

  if v_request.status = 'READY' then
    update private.execution_requests
       set status = 'RUNNING'
     where request_id = v_request.request_id
       and status = 'READY';
    if not found then raise exception 'EXECUTION_REQUEST_STATE_CONFLICT' using errcode = '40001'; end if;
  end if;

  if p_status = 'FAILED' then
    update private.execution_requests set status = 'FAILED'
     where request_id = v_request.request_id and status = 'RUNNING';
  elsif p_status in ('AMBIGUOUS','RECONCILIATION_REQUIRED') then
    update private.execution_requests set status = 'BLOCKED'
     where request_id = v_request.request_id and status = 'RUNNING';
  end if;
  if not found and p_status <> 'ACKNOWLEDGED' then
    raise exception 'EXECUTION_REQUEST_STATE_CONFLICT' using errcode = '40001';
  end if;

  select
    count(*)::integer,
    coalesce(jsonb_agg(r.record_id order by r.record_id) filter (where r.data->>'status' = 'COMPLETED'), '[]'::jsonb),
    coalesce(jsonb_agg(r.record_id order by r.record_id) filter (where r.data->>'status' = 'FAILED'), '[]'::jsonb),
    coalesce(jsonb_agg(r.record_id order by r.record_id) filter (where r.data->>'status' = 'BLOCKED'), '[]'::jsonb),
    coalesce(bool_or(r.data->>'status' = 'RUNNING'), false),
    coalesce(bool_or(r.data->>'status' = 'VERIFYING'), false)
  into v_total, v_completed, v_failed, v_blocked, v_has_running, v_has_verifying
  from public.happy_tenant_records r
  where r.organization_id = p_organization_id
    and r.workspace_id = p_workspace_id
    and r.user_id = v_actor
    and r.entity_type = 'TASK'
    and r.data->>'missionId' = v_outbox.mission_id;

  v_completed_count := jsonb_array_length(v_completed);
  v_progress := case when v_total = 0 then 0
    else round((v_completed_count::numeric / v_total::numeric) * 100)::integer end;
  v_mission_status := case
    when jsonb_array_length(v_failed) > 0 then 'FAILED'
    when jsonb_array_length(v_blocked) > 0 then 'BLOCKED'
    when v_total > 0 and v_completed_count = v_total then 'COMPLETED'
    when v_has_running then 'RUNNING'
    when v_has_verifying then 'VERIFYING'
    else 'READY'
  end;

  update public.happy_tenant_records
     set data = jsonb_set(
           jsonb_set(
             jsonb_set(
               jsonb_set(
                 jsonb_set(
                   jsonb_set(data, '{status}', to_jsonb(v_mission_status), false),
                   '{completedTaskIds}', v_completed, false
                 ),
                 '{failedTaskIds}', v_failed, false
               ),
               '{blockedTaskIds}', v_blocked, false
             ),
             '{progressPercent}', to_jsonb(v_progress), false
           ),
           '{updatedAt}', to_jsonb(v_updated_at_iso), false
         ),
         version = version + 1,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and entity_type = 'MISSION'
     and record_id = v_outbox.mission_id
     and version = v_mission_version;
  if not found then raise exception 'MISSION_VERSION_CONFLICT' using errcode = '40001'; end if;

  return v_outbox;
end;
$outcome$;
     or p_status is null
     or p_status not in ('ACKNOWLEDGED','AMBIGUOUS','FAILED','RECONCILIATION_REQUIRED')
     or p_outcome is null
     or jsonb_typeof(p_outcome) is distinct from 'object' then
    raise exception 'INVALID_DISPATCH_OUTCOME' using errcode = '22023';
  end if;

  -- Discover immutable mission/task selectors without taking the outbox lock.
  -- All mutating paths then lock mission -> task -> lease -> outbox -> request.
  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id
     and o.workspace_id = p_workspace_id
     and o.user_id = v_actor
     and o.outbox_id = p_outbox_id;
  if not found then raise exception 'OUTBOX_NOT_FOUND' using errcode = 'P0002'; end if;

  select r.data, r.version into v_mission, v_mission_version
    from public.happy_tenant_records r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.user_id = v_actor
     and r.entity_type = 'MISSION'
     and r.record_id = v_outbox.mission_id
   for update;
  if not found then raise exception 'MISSION_NOT_FOUND' using errcode = 'P0002'; end if;

  select r.data, r.version into v_task, v_task_version
    from public.happy_tenant_records r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.user_id = v_actor
     and r.entity_type = 'TASK'
     and r.record_id = v_outbox.task_id
   for update;
  if not found
     or v_task->>'missionId' is distinct from v_outbox.mission_id
     or v_task->>'status' <> 'RUNNING'
     or jsonb_typeof(v_mission->'taskIds') <> 'array'
     or not ((v_mission->'taskIds') ? v_outbox.task_id) then
    raise exception 'TASK_NOT_RUNNING_OR_MISSION_BINDING_MISMATCH' using errcode = '55000';
  end if;

  select * into v_lease
    from public.happy_mission_task_leases l
   where l.organization_id = p_organization_id
     and l.workspace_id = p_workspace_id
     and l.user_id = v_actor
     and l.mission_id = v_outbox.mission_id
     and l.task_id = v_outbox.task_id
   for update;
  if not found
     or v_lease.lease_id <> p_lease_id
     or v_lease.lease_id <> v_outbox.lease_id
     or v_lease.owner_id <> p_owner_id
     or v_lease.fencing_token <> p_fencing_token
     or v_lease.fencing_token <> v_outbox.fencing_token then
    raise exception 'STALE_LEASE_OUTCOME' using errcode = '55000';
  end if;

  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id
     and o.workspace_id = p_workspace_id
     and o.user_id = v_actor
     and o.outbox_id = p_outbox_id
   for update;
  if not found or v_outbox.status <> 'DISPATCHED' then
    raise exception 'OUTBOX_OUTCOME_ALREADY_RECORDED_OR_NOT_DISPATCHED' using errcode = '55000';
  end if;

  select * into v_request
    from private.execution_requests r
   where r.request_id = v_outbox.execution_request_id
     and r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.requester_user_id = v_actor
     and r.executor_user_id = v_actor
     and r.mission_id = v_outbox.mission_id
     and r.task_id = v_outbox.task_id
   for update;
  if not found
     or v_request.approval_status <> 'APPROVED'
     or v_request.required_approval_role <> 'FOUNDER'
     or v_request.decided_by is null
     or v_request.decided_by in (v_request.requester_user_id,v_request.executor_user_id)
     or v_request.decided_at is null
     or v_request.status not in ('READY','RUNNING') then
    raise exception 'PERSISTED_APPROVED_EXECUTION_REQUEST_REQUIRED' using errcode = '42501';
  end if;

  update public.happy_execution_dispatch_outbox
     set status = p_status,
         outcome = p_outcome,
         updated_at = clock_timestamp()
   where outbox_id = p_outbox_id
     and status = 'DISPATCHED'
  returning * into v_outbox;
  if not found then
    raise exception 'OUTBOX_OUTCOME_ALREADY_RECORDED_OR_NOT_DISPATCHED' using errcode = '55000';
  end if;

  -- Persist provider outcome into the task/request lifecycle. ACKNOWLEDGED
  -- means VERIFYING, never COMPLETED; only a later verification boundary may
  -- release dependent tasks. Ambiguous results become BLOCKED, not replayable.
  v_task_status := case
    when p_status = 'ACKNOWLEDGED' then 'VERIFYING'
    when p_status = 'FAILED' then 'FAILED'
    else 'BLOCKED'
  end;

  v_updated_at_iso := to_char(
    clock_timestamp() at time zone 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  );

  update public.happy_tenant_records
     set data = jsonb_set(
           jsonb_set(data, '{status}', to_jsonb(v_task_status), false),
           '{updatedAt}', to_jsonb(v_updated_at_iso), false
         ),
         version = version + 1,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and entity_type = 'TASK'
     and record_id = v_outbox.task_id
     and version = v_task_version;
  if not found then raise exception 'TASK_VERSION_CONFLICT' using errcode = '40001'; end if;

  if v_request.status = 'READY' then
    update private.execution_requests
       set status = 'RUNNING'
     where request_id = v_request.request_id
       and status = 'READY';
    if not found then raise exception 'EXECUTION_REQUEST_STATE_CONFLICT' using errcode = '40001'; end if;
  end if;

  if p_status = 'FAILED' then
    update private.execution_requests set status = 'FAILED'
     where request_id = v_request.request_id and status = 'RUNNING';
  elsif p_status in ('AMBIGUOUS','RECONCILIATION_REQUIRED') then
    update private.execution_requests set status = 'BLOCKED'
     where request_id = v_request.request_id and status = 'RUNNING';
  end if;
  if not found and p_status <> 'ACKNOWLEDGED' then
    raise exception 'EXECUTION_REQUEST_STATE_CONFLICT' using errcode = '40001';
  end if;

  select
    count(*)::integer,
    coalesce(jsonb_agg(r.record_id order by r.record_id) filter (where r.data->>'status' = 'COMPLETED'), '[]'::jsonb),
    coalesce(jsonb_agg(r.record_id order by r.record_id) filter (where r.data->>'status' = 'FAILED'), '[]'::jsonb),
    coalesce(jsonb_agg(r.record_id order by r.record_id) filter (where r.data->>'status' = 'BLOCKED'), '[]'::jsonb),
    coalesce(bool_or(r.data->>'status' = 'RUNNING'), false),
    coalesce(bool_or(r.data->>'status' = 'VERIFYING'), false)
  into v_total, v_completed, v_failed, v_blocked, v_has_running, v_has_verifying
  from public.happy_tenant_records r
  where r.organization_id = p_organization_id
    and r.workspace_id = p_workspace_id
    and r.user_id = v_actor
    and r.entity_type = 'TASK'
    and r.data->>'missionId' = v_outbox.mission_id;

  v_completed_count := jsonb_array_length(v_completed);
  v_progress := case when v_total = 0 then 0
    else round((v_completed_count::numeric / v_total::numeric) * 100)::integer end;
  v_mission_status := case
    when jsonb_array_length(v_failed) > 0 then 'FAILED'
    when jsonb_array_length(v_blocked) > 0 then 'BLOCKED'
    when v_total > 0 and v_completed_count = v_total then 'COMPLETED'
    when v_has_running then 'RUNNING'
    when v_has_verifying then 'VERIFYING'
    else 'READY'
  end;

  update public.happy_tenant_records
     set data = jsonb_set(
           jsonb_set(
             jsonb_set(
               jsonb_set(
                 jsonb_set(
                   jsonb_set(data, '{status}', to_jsonb(v_mission_status), false),
                   '{completedTaskIds}', v_completed, false
                 ),
                 '{failedTaskIds}', v_failed, false
               ),
               '{blockedTaskIds}', v_blocked, false
             ),
             '{progressPercent}', to_jsonb(v_progress), false
           ),
           '{updatedAt}', to_jsonb(v_updated_at_iso), false
         ),
         version = version + 1,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and entity_type = 'MISSION'
     and record_id = v_outbox.mission_id
     and version = v_mission_version;
  if not found then raise exception 'MISSION_VERSION_CONFLICT' using errcode = '40001'; end if;

  return v_outbox;
end;
$outcome$;

revoke all on function private.happy_worker_record_recovered_dispatch_outcome(
  uuid,uuid,uuid,uuid,uuid,text,text,jsonb
) from public, anon, authenticated, service_role;
grant execute on function private.happy_worker_record_recovered_dispatch_outcome(
  uuid,uuid,uuid,uuid,uuid,text,text,jsonb
) to happy_worker_dispatch;

grant create on schema private to happy_worker_scheduler_rpc_owner;
alter function private.happy_worker_record_recovered_dispatch_outcome(
  uuid,uuid,uuid,uuid,uuid,text,text,jsonb
) owner to happy_worker_scheduler_rpc_owner;
revoke create on schema private from happy_worker_scheduler_rpc_owner;

do $assert_recovered_outcome_acl$
declare
  v_count integer;
begin
  select count(*) into v_count
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid=p.pronamespace
   where n.nspname='private'
     and has_function_privilege('happy_worker_dispatch',p.oid,'EXECUTE');
  if v_count <> 27 then
    raise exception 'Worker RPC allowlist must contain exactly 27 functions after recovered outcome';
  end if;
  if not has_function_privilege('happy_worker_dispatch',
       'private.happy_worker_record_recovered_dispatch_outcome(uuid,uuid,uuid,uuid,uuid,text,text,jsonb)',
       'EXECUTE')
     or has_function_privilege('anon',
       'private.happy_worker_record_recovered_dispatch_outcome(uuid,uuid,uuid,uuid,uuid,text,text,jsonb)',
       'EXECUTE')
     or has_function_privilege('authenticated',
       'private.happy_worker_record_recovered_dispatch_outcome(uuid,uuid,uuid,uuid,uuid,text,text,jsonb)',
       'EXECUTE')
     or has_function_privilege('service_role',
       'private.happy_worker_record_recovered_dispatch_outcome(uuid,uuid,uuid,uuid,uuid,text,text,jsonb)',
       'EXECUTE') then
    raise exception 'Recovered outcome RPC execution boundary is invalid';
  end if;
  if has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_attempts','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_attempts','UPDATE')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_recovery_capabilities','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_recovery_capabilities','UPDATE') then
    raise exception 'Recovered outcome must not grant worker direct table access';
  end if;
end
$assert_recovered_outcome_acl$;

commit;
