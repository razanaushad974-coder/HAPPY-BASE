-- Bind every new durable execution request to the exact persisted mission/task action.
-- Additive guard: no worker dispatch or hosted database mutation is performed by this migration.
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
  -- Legacy rows without the authenticated immutable envelope are inert and
  -- remain governed by their existing fail-closed lifecycle.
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

  return new;
end;
$task_binding$;

-- Execute the guard under the same isolated NOLOGIN/NOBYPASSRLS owner that
-- already has tenant-scoped read-only access to mission/task snapshots.

-- NOBYPASSRLS guard owner can inspect only the caller's own active tenant
-- snapshots. Install this policy as part of the canonical migration, not only
-- in disposable test setup.
grant execute on function public.happy_has_active_tenant_scope(uuid,uuid)
  to happy_execution_request_create_rpc_owner;
drop policy if exists happy_tenant_records_execution_create_select
  on public.happy_tenant_records;
create policy happy_tenant_records_execution_create_select
  on public.happy_tenant_records
  for select to happy_execution_request_create_rpc_owner
  using (
    user_id = (select auth.uid())
    and public.happy_has_active_tenant_scope(organization_id,workspace_id)
  );
grant create on schema public to happy_execution_request_create_rpc_owner;
alter function public.happy_guard_execution_request_task_binding()
  owner to happy_execution_request_create_rpc_owner;
revoke create on schema public from happy_execution_request_create_rpc_owner;

drop trigger if exists happy_execution_request_task_binding_guard
  on private.execution_requests;
create trigger happy_execution_request_task_binding_guard
before insert on private.execution_requests
for each row execute function public.happy_guard_execution_request_task_binding();

revoke all on function public.happy_guard_execution_request_task_binding()
  from public, anon, authenticated, service_role;

do $assert$
declare
  v_owner name;
  v_role pg_catalog.pg_roles%rowtype;
begin
  select * into v_role from pg_catalog.pg_roles
   where rolname = 'happy_execution_request_create_rpc_owner';
  if not found or v_role.rolcanlogin or v_role.rolbypassrls or v_role.rolsuper
     or v_role.rolcreatedb or v_role.rolcreaterole or v_role.rolinherit
     or v_role.rolreplication then
    raise exception 'Execution request task-binding owner must be NOLOGIN/NOBYPASSRLS';
  end if;

  select pg_catalog.pg_get_userbyid(proowner)
    into v_owner
    from pg_catalog.pg_proc
   where oid = 'public.happy_guard_execution_request_task_binding()'::regprocedure;

  if v_owner <> 'happy_execution_request_create_rpc_owner' then
    raise exception 'Execution request task-binding guard owner mismatch';
  end if;
  if has_function_privilege('anon',
       'public.happy_guard_execution_request_task_binding()','EXECUTE')
     or has_function_privilege('authenticated',
       'public.happy_guard_execution_request_task_binding()','EXECUTE')
     or has_function_privilege('service_role',
       'public.happy_guard_execution_request_task_binding()','EXECUTE') then
    raise exception 'Execution request task-binding guard is exposed to API roles';
  end if;
  if not has_column_privilege('happy_execution_request_create_rpc_owner',
       'public.happy_tenant_records','data','SELECT')
     or not exists (
       select 1 from pg_catalog.pg_policies
        where schemaname = 'public'
          and tablename = 'happy_tenant_records'
          and policyname = 'happy_tenant_records_execution_create_select'
     ) then
    raise exception 'Execution request task-binding owner lacks scoped snapshot read policy';
  end if;
end
$assert$;

commit;
