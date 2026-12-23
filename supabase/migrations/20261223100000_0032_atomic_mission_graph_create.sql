-- HAPPY atomic mission graph creation RPC.
-- Local migration replay and CI validation only until hosted schema, owner grants,
-- RLS, and real authenticated JWT integration are independently verified.
-- This closes the PostgREST transaction gap: mission and all tasks are inserted
-- by one database transaction, never by a sequence of independent HTTP calls.

begin;

create or replace function public.happy_create_mission_graph(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_mission jsonb,
  p_tasks jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $mission_graph$
declare
  v_actor uuid;
  v_task jsonb;
  v_task_ids text[];
  v_inserted integer := 0;
  v_task_id text;
begin
  v_actor := private.happy_current_authenticated_user_id();
  if v_actor is null
     or not public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) then
    raise exception 'TENANT_SCOPE_DENIED' using errcode = '42501';
  end if;

  if p_mission is null
     or jsonb_typeof(p_mission) is distinct from 'object'
     or p_tasks is null
     or jsonb_typeof(p_tasks) is distinct from 'array'
     or jsonb_array_length(p_tasks) < 1
     or jsonb_array_length(p_tasks) > 100
     or coalesce(p_mission->>'id', '') = ''
     or coalesce(p_mission->>'status', '') not in ('READY', 'WAITING_APPROVAL')
     or jsonb_typeof(p_mission->'taskIds') is distinct from 'array'
     or jsonb_array_length(p_mission->'taskIds') <> jsonb_array_length(p_tasks) then
    raise exception 'MISSION_GRAPH_INVALID' using errcode = '22023';
  end if;

  select array_agg(value order by ordinality)
    into v_task_ids
    from jsonb_array_elements_text(p_mission->'taskIds') with ordinality as ids(value, ordinality);

  if v_task_ids is null
     or cardinality(v_task_ids) <> (select count(distinct id) from unnest(v_task_ids) as id)
     or exists (select 1 from unnest(v_task_ids) as id where id is null or length(btrim(id)) = 0) then
    raise exception 'MISSION_GRAPH_INVALID_TASK_IDS' using errcode = '22023';
  end if;

  if exists (
    select 1
      from jsonb_array_elements(p_tasks) as task(value)
     where jsonb_typeof(task.value) is distinct from 'object'
        or coalesce(task.value->>'id', '') = ''
        or task.value->>'missionId' is distinct from p_mission->>'id'
        or task.value->>'status' is distinct from 'PENDING'
        or jsonb_typeof(task.value->'dependencyIds') is distinct from 'array'
        or jsonb_typeof(task.value->'dependentTaskIds') is distinct from 'array'
  ) then
    raise exception 'MISSION_GRAPH_INVALID_TASK' using errcode = '22023';
  end if;

  if exists (
    select 1
      from (
        select value->>'id' as task_id, ordinality
          from jsonb_array_elements(p_tasks) with ordinality
      ) submitted
     where submitted.task_id is distinct from v_task_ids[submitted.ordinality]
  ) then
    raise exception 'MISSION_GRAPH_TASK_ORDER_MISMATCH' using errcode = '22023';
  end if;

  if exists (
    select 1
      from jsonb_array_elements(p_tasks) as task(value)
      cross join lateral jsonb_array_elements_text(task.value->'dependencyIds') as dependency(task_id)
     where not (v_task_ids @> array[dependency.task_id]::text[])
  ) then
    raise exception 'MISSION_GRAPH_FOREIGN_DEPENDENCY' using errcode = '22023';
  end if;

  -- Reject cyclic dependency graphs at the database boundary as well as in
  -- the application planner. The path array prevents recursive revisits.
  if exists (
    with recursive edges(task_id, dependency_id) as (
      select task.value->>'id', dependency.value
        from jsonb_array_elements(p_tasks) as task(value)
        cross join lateral jsonb_array_elements_text(task.value->'dependencyIds') as dependency(value)
    ),
    walk(start_id, current_id, path, cycle) as (
      select edge.task_id, edge.dependency_id,
             array[edge.task_id, edge.dependency_id]::text[],
             edge.task_id = edge.dependency_id
        from edges edge
      union all
      select walk.start_id, edge.dependency_id,
             walk.path || edge.dependency_id,
             edge.dependency_id = any(walk.path)
        from walk
        join edges edge on edge.task_id = walk.current_id
       where not walk.cycle
    )
    select 1 from walk where cycle
  ) then
    raise exception 'MISSION_GRAPH_CYCLE' using errcode = '22023';
  end if;

  insert into public.happy_tenant_records
    (organization_id, workspace_id, user_id, entity_type, record_id, version, data)
  values
    (p_organization_id, p_workspace_id, v_actor, 'MISSION', p_mission->>'id', 1, p_mission);

  for v_task in select value from jsonb_array_elements(p_tasks)
  loop
    v_task_id := v_task->>'id';
    insert into public.happy_tenant_records
      (organization_id, workspace_id, user_id, entity_type, record_id, version, data)
    values
      (p_organization_id, p_workspace_id, v_actor, 'TASK', v_task_id, 1, v_task);
    v_inserted := v_inserted + 1;
  end loop;

  if v_inserted <> cardinality(v_task_ids) then
    raise exception 'MISSION_GRAPH_INSERT_COUNT_MISMATCH' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'missionId', p_mission->>'id',
    'taskCount', v_inserted,
    'status', 'CREATED'
  );
end;
$mission_graph$;

grant create on schema public to happy_tenant_scope_rpc_owner;
alter function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  owner to happy_tenant_scope_rpc_owner;
revoke create on schema public from happy_tenant_scope_rpc_owner;

revoke all on function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  from public, anon, service_role;
grant execute on function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  to authenticated;

commit;
