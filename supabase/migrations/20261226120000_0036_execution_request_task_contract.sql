-- Require execution capability and immutable JSON input to match the persisted mission task.
-- This migration only tightens request creation; it does not dispatch work.
begin;

create or replace function public.happy_guard_execution_request_task_binding()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $task_binding$
declare
  v_mission jsonb;
  v_task jsonb;
begin
  -- Legacy rows without an authenticated execution envelope remain inert.
  if new.capability is null then
    return new;
  end if;

  select snapshot.data
    into v_mission
    from public.happy_tenant_records snapshot
   where snapshot.organization_id = new.organization_id
     and snapshot.workspace_id = new.workspace_id
     and snapshot.user_id = new.requester_user_id
     and snapshot.entity_type = 'MISSION'
     and snapshot.record_id = new.mission_id
     and snapshot.data->>'id' = new.mission_id
   limit 1;

  if not found
     or coalesce(v_mission->>'status','') not in ('READY','RUNNING','VERIFYING')
     or jsonb_typeof(v_mission->'taskIds') is distinct from 'array'
     or not ((v_mission->'taskIds') ? new.task_id) then
    raise exception 'EXECUTION_REQUEST_MISSION_TASK_BINDING_MISMATCH'
      using errcode = '23514';
  end if;

  select snapshot.data
    into v_task
    from public.happy_tenant_records snapshot
   where snapshot.organization_id = new.organization_id
     and snapshot.workspace_id = new.workspace_id
     and snapshot.user_id = new.requester_user_id
     and snapshot.entity_type = 'TASK'
     and snapshot.record_id = new.task_id
     and snapshot.data->>'id' = new.task_id
     and snapshot.data->>'missionId' = new.mission_id
   limit 1;

  if not found
     or coalesce(v_task->>'status','') not in ('PENDING','READY','RUNNING')
     or v_task->>'action' is distinct from new.action then
    raise exception 'EXECUTION_REQUEST_TASK_ACTION_MISMATCH'
      using errcode = '23514';
  end if;

  if nullif(v_task->'targetReference','null'::jsonb)
       is distinct from new.target_reference then
    raise exception 'EXECUTION_REQUEST_TASK_TARGET_MISMATCH'
      using errcode = '23514';
  end if;

  -- Capability and operation input are immutable task data, not caller choices.
  if nullif(v_task->>'executionCapability','') is distinct from new.capability then
    raise exception 'EXECUTION_REQUEST_TASK_CAPABILITY_MISMATCH'
      using errcode = '23514';
  end if;

  if nullif(v_task->'executionInput','null'::jsonb) is distinct from new.input then
    raise exception 'EXECUTION_REQUEST_TASK_INPUT_MISMATCH'
      using errcode = '23514';
  end if;

  return new;
end;
$task_binding$;

-- CREATE OR REPLACE preserves the restricted owner and existing trigger binding.
do $assert$
declare
  v_owner name;
begin
  select pg_catalog.pg_get_userbyid(proowner)
    into v_owner
    from pg_catalog.pg_proc
   where oid = 'public.happy_guard_execution_request_task_binding()'::regprocedure;

  if v_owner <> 'happy_execution_request_create_rpc_owner' then
    raise exception 'Execution request task-contract guard owner mismatch';
  end if;

  if has_function_privilege('anon',
       'public.happy_guard_execution_request_task_binding()','EXECUTE')
     or has_function_privilege('authenticated',
       'public.happy_guard_execution_request_task_binding()','EXECUTE')
     or has_function_privilege('service_role',
       'public.happy_guard_execution_request_task_binding()','EXECUTE') then
    raise exception 'Execution request task-contract guard is exposed to API roles';
  end if;
end
$assert$;

commit;
