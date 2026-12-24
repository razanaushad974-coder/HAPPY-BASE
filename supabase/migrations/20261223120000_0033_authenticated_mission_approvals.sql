-- Authenticated founder mission approval inbox and atomic decision workflow.
-- Additive candidate: local PostgreSQL 17 replay and JWT tests required before
-- any hosted staging application. Production is not modified by this source change.
begin;

-- The approval RPC derives the caller from auth.uid() and independently
-- rechecks active organization/workspace membership plus founder ownership.
-- Dedicated NOLOGIN owner: do not broaden the generic tenant persistence
-- owner. This role can read/update records only inside the caller's active
-- tenant and is reachable solely through the two founder-checked RPCs.
do $role$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname='happy_mission_approval_rpc_owner_v2') then
    create role happy_mission_approval_rpc_owner_v2
      with nologin nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls;
  else
    if exists (
      select 1 from pg_catalog.pg_roles
       where rolname='happy_mission_approval_rpc_owner_v2'
         and (rolcanlogin or rolsuper or rolcreatedb or rolcreaterole
              or rolinherit or rolreplication or rolbypassrls)
    ) then
      raise exception 'Mission approval RPC owner role already exists with unsafe attributes';
    end if;
  end if;
end
$role$;

-- Supabase's migration executor is postgres. Grant only this trusted
-- administrative role membership so it can transfer SECURITY DEFINER
-- function ownership, matching the established tenant-scope owner pattern.
grant happy_mission_approval_rpc_owner_v2 to postgres;

grant usage on schema private, public to happy_mission_approval_rpc_owner_v2;
grant execute on function private.happy_current_authenticated_user_id()
  to happy_mission_approval_rpc_owner_v2;
grant execute on function public.happy_lock_active_tenant_scope(uuid,uuid)
  to happy_mission_approval_rpc_owner_v2;
grant execute on function public.happy_has_active_tenant_scope(uuid,uuid)
  to happy_mission_approval_rpc_owner_v2;

-- The approval owner has read-only visibility of canonical membership rows.
-- It cannot mutate identity or membership data.
drop policy if exists happy_mission_approval_rpc_owner_v2_select on private.organizations;
create policy happy_mission_approval_rpc_owner_v2_select on private.organizations
  for select to happy_mission_approval_rpc_owner_v2 using (true);
drop policy if exists happy_mission_approval_rpc_owner_v2_select on private.workspaces;
create policy happy_mission_approval_rpc_owner_v2_select on private.workspaces
  for select to happy_mission_approval_rpc_owner_v2 using (true);
drop policy if exists happy_mission_approval_rpc_owner_v2_select on private.organization_memberships;
create policy happy_mission_approval_rpc_owner_v2_select on private.organization_memberships
  for select to happy_mission_approval_rpc_owner_v2 using (true);
drop policy if exists happy_mission_approval_rpc_owner_v2_select on private.workspace_memberships;
create policy happy_mission_approval_rpc_owner_v2_select on private.workspace_memberships
  for select to happy_mission_approval_rpc_owner_v2 using (true);

grant select (organization_id, status) on private.organizations
  to happy_mission_approval_rpc_owner_v2;
grant select (organization_id, workspace_id, status) on private.workspaces
  to happy_mission_approval_rpc_owner_v2;
grant select (organization_id, user_id, status, role) on private.organization_memberships
  to happy_mission_approval_rpc_owner_v2;
grant select (organization_id, workspace_id, user_id, status, role) on private.workspace_memberships
  to happy_mission_approval_rpc_owner_v2;

-- The atomic decision RPC takes row-level FOR SHARE/UPDATE locks while
-- checking organization, workspace, and both membership rows. PostgreSQL
-- requires UPDATE privilege for these locking reads. Grant it only on the
-- status column; RLS WITH CHECK(false) makes every attempted update fail.
grant update (status) on private.organizations, private.workspaces,
  private.organization_memberships, private.workspace_memberships
  to happy_mission_approval_rpc_owner_v2;
drop policy if exists happy_mission_approval_rpc_owner_v2_lock on private.organizations;
create policy happy_mission_approval_rpc_owner_v2_lock on private.organizations
  for update to happy_mission_approval_rpc_owner_v2 using (true) with check (false);
drop policy if exists happy_mission_approval_rpc_owner_v2_lock on private.workspaces;
create policy happy_mission_approval_rpc_owner_v2_lock on private.workspaces
  for update to happy_mission_approval_rpc_owner_v2 using (true) with check (false);
drop policy if exists happy_mission_approval_rpc_owner_v2_lock on private.organization_memberships;
create policy happy_mission_approval_rpc_owner_v2_lock on private.organization_memberships
  for update to happy_mission_approval_rpc_owner_v2 using (true) with check (false);
drop policy if exists happy_mission_approval_rpc_owner_v2_lock on private.workspace_memberships;
create policy happy_mission_approval_rpc_owner_v2_lock on private.workspace_memberships
  for update to happy_mission_approval_rpc_owner_v2 using (true) with check (false);

-- The dedicated owner may inspect tenant records and update only their JSON
-- payload/version/timestamp. The RLS policy limits every row to the active
-- JWT tenant; user_id and tenant identity columns are never writable.
drop policy if exists happy_mission_approval_rpc_owner_v2_select on public.happy_tenant_records;
create policy happy_mission_approval_rpc_owner_v2_select on public.happy_tenant_records
  for select to happy_mission_approval_rpc_owner_v2
  using (public.happy_has_active_tenant_scope(organization_id, workspace_id));
drop policy if exists happy_mission_approval_rpc_owner_v2_insert on public.happy_tenant_records;
create policy happy_mission_approval_rpc_owner_v2_insert on public.happy_tenant_records
  for insert to happy_mission_approval_rpc_owner_v2
  with check (
    user_id = private.happy_current_authenticated_user_id()
    and version = 1
    and public.happy_has_active_tenant_scope(organization_id, workspace_id)
  );
drop policy if exists happy_mission_approval_rpc_owner_v2_update on public.happy_tenant_records;
create policy happy_mission_approval_rpc_owner_v2_update on public.happy_tenant_records
  for update to happy_mission_approval_rpc_owner_v2
  using (public.happy_has_active_tenant_scope(organization_id, workspace_id))
  with check (public.happy_has_active_tenant_scope(organization_id, workspace_id));

grant select on public.happy_tenant_records to happy_mission_approval_rpc_owner_v2;
grant insert (organization_id, workspace_id, user_id, entity_type, record_id, version, data, created_at, updated_at)
  on public.happy_tenant_records to happy_mission_approval_rpc_owner_v2;
grant update (data, version, updated_at) on public.happy_tenant_records
  to happy_mission_approval_rpc_owner_v2;

create or replace function public.list_authenticated_mission_approvals(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_limit integer default 50
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $list_approvals$
declare
  v_actor uuid;
  v_is_founder boolean;
  v_approvals jsonb;
begin
  v_actor := private.happy_current_authenticated_user_id();
  if v_actor is null then
    raise exception 'MISSION_APPROVAL_NOT_AUTHORIZED' using errcode = '42501';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'MISSION_APPROVAL_INVALID_LIMIT' using errcode = '22023';
  end if;
  if not public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) then
    raise exception 'MISSION_APPROVAL_SCOPE_DENIED' using errcode = '42501';
  end if;

  select exists (
    select 1
      from private.organization_memberships om
      join private.workspace_memberships wm
        on wm.organization_id = om.organization_id
       and wm.user_id = om.user_id
     where om.organization_id = p_organization_id
       and wm.workspace_id = p_workspace_id
       and om.user_id = v_actor
       and om.status = 'ACTIVE'
       and wm.status = 'ACTIVE'
       and om.role = 'FOUNDER'
       and wm.role = 'OWNER'
  ) into v_is_founder;

  if not v_is_founder then
    raise exception 'MISSION_APPROVAL_NOT_AUTHORIZED' using errcode = '42501';
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'missionId', q.record_id,
        'missionVersion', q.version,
        'goal', q.data->>'goal',
        'status', q.data->>'status',
        'requestedAt', q.created_at,
        'reason', coalesce(q.data->>'approvalReason', 'Founder approval required by mission policy.')
      ) order by q.created_at, q.record_id
    ),
    '[]'::jsonb
  ) into v_approvals
  from (
    select r.record_id, r.version, r.data, r.created_at
      from public.happy_tenant_records r
     where r.organization_id = p_organization_id
       and r.workspace_id = p_workspace_id
       and r.entity_type = 'MISSION'
       and r.data->>'status' = 'WAITING_APPROVAL'
     order by r.created_at, r.record_id
     limit p_limit
  ) q;

  return jsonb_build_object('approvals', v_approvals);
end;
$list_approvals$;

create or replace function public.decide_authenticated_mission_approval(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_mission_id text,
  p_expected_mission_version bigint,
  p_decision text,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $decide_approval$
declare
  v_actor uuid;
  v_is_founder boolean;
  v_mission public.happy_tenant_records%rowtype;
  v_task_id text;
  v_task public.happy_tenant_records%rowtype;
  v_task_count integer := 0;
  v_expected_task_count integer;
  v_next_status text;
  v_now timestamptz := clock_timestamp();
  v_approval_id uuid := gen_random_uuid();
  v_approval_record_id text;
  v_approval jsonb;
begin
  v_actor := private.happy_current_authenticated_user_id();
  if v_actor is null then
    raise exception 'MISSION_APPROVAL_NOT_AUTHORIZED' using errcode = '42501';
  end if;
  if p_mission_id is null or length(btrim(p_mission_id)) = 0
     or length(p_mission_id) > 128
     or p_expected_mission_version is null or p_expected_mission_version < 1
     or p_decision is null or p_decision not in ('APPROVED','REJECTED')
     or p_reason is null or length(btrim(p_reason)) < 1
     or length(p_reason) > 1000 then
    raise exception 'MISSION_APPROVAL_INVALID_INPUT' using errcode = '22023';
  end if;

  if not public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) then
    raise exception 'MISSION_APPROVAL_SCOPE_DENIED' using errcode = '42501';
  end if;

  select exists (
    select 1
      from private.organization_memberships om
      join private.workspace_memberships wm
        on wm.organization_id = om.organization_id
       and wm.user_id = om.user_id
     where om.organization_id = p_organization_id
       and wm.workspace_id = p_workspace_id
       and om.user_id = v_actor
       and om.status = 'ACTIVE'
       and wm.status = 'ACTIVE'
       and om.role = 'FOUNDER'
       and wm.role = 'OWNER'
  ) into v_is_founder;

  if not v_is_founder then
    raise exception 'MISSION_APPROVAL_NOT_AUTHORIZED' using errcode = '42501';
  end if;

  select r.* into v_mission
    from public.happy_tenant_records r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.entity_type = 'MISSION'
     and r.record_id = p_mission_id
   for update;

  if not found then
    raise exception 'MISSION_APPROVAL_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_mission.version <> p_expected_mission_version then
    raise exception 'MISSION_APPROVAL_VERSION_CONFLICT' using errcode = '40001';
  end if;
  if v_mission.data->>'status' <> 'WAITING_APPROVAL' then
    raise exception 'MISSION_NOT_AWAITING_APPROVAL' using errcode = '55000';
  end if;
  if jsonb_typeof(v_mission.data->'taskIds') is distinct from 'array'
     or jsonb_array_length(v_mission.data->'taskIds') < 1
     or jsonb_array_length(v_mission.data->'taskIds') > 100 then
    raise exception 'MISSION_TASK_GRAPH_INVALID' using errcode = '22023';
  end if;

  v_expected_task_count := jsonb_array_length(v_mission.data->'taskIds');
  for v_task_id in
    select value from jsonb_array_elements_text(v_mission.data->'taskIds')
  loop
    select r.* into v_task
      from public.happy_tenant_records r
     where r.organization_id = p_organization_id
       and r.workspace_id = p_workspace_id
       and r.entity_type = 'TASK'
       and r.record_id = v_task_id
     for update;

    if not found
       or v_task.data->>'missionId' is distinct from p_mission_id
       or v_task.data->>'status' is distinct from 'PENDING' then
      raise exception 'MISSION_TASK_GRAPH_INVALID' using errcode = '55000';
    end if;
    v_task_count := v_task_count + 1;

    if p_decision = 'REJECTED' then
      update public.happy_tenant_records
         set data = jsonb_set(v_task.data, '{status}', to_jsonb('CANCELLED'::text), true)
                    || jsonb_build_object('updatedAt', v_now),
             version = version + 1,
             updated_at = v_now
       where organization_id = p_organization_id
         and workspace_id = p_workspace_id
         and user_id = v_task.user_id
         and entity_type = 'TASK'
         and record_id = v_task_id
         and version = v_task.version;
      if not found then
        raise exception 'MISSION_TASK_GRAPH_INVALID' using errcode = '40001';
      end if;
    end if;
  end loop;

  if v_task_count <> v_expected_task_count then
    raise exception 'MISSION_TASK_GRAPH_INVALID' using errcode = '22023';
  end if;

  v_next_status := case when p_decision = 'APPROVED' then 'READY' else 'CANCELLED' end;
  update public.happy_tenant_records
     set data = jsonb_set(v_mission.data, '{status}', to_jsonb(v_next_status), true)
                || jsonb_build_object('updatedAt', v_now),
         version = version + 1,
         updated_at = v_now
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_mission.user_id
     and entity_type = 'MISSION'
     and record_id = p_mission_id
     and version = p_expected_mission_version
  returning * into v_mission;

  if not found then
    raise exception 'MISSION_APPROVAL_VERSION_CONFLICT' using errcode = '40001';
  end if;

  v_approval_record_id := p_mission_id || ':' || p_expected_mission_version::text;
  v_approval := jsonb_build_object(
    'id', v_approval_id,
    'missionId', p_mission_id,
    'missionVersionBeforeDecision', p_expected_mission_version,
    'missionVersionAfterDecision', v_mission.version,
    'decision', p_decision,
    'reason', btrim(p_reason),
    'actorUserId', v_actor,
    'decidedAt', v_now,
    'status', 'RECORDED'
  );

  insert into public.happy_tenant_records
    (organization_id, workspace_id, user_id, entity_type, record_id, version, data, created_at, updated_at)
  values
    (p_organization_id, p_workspace_id, v_actor, 'APPROVAL',
     v_approval_record_id, 1, v_approval, v_now, v_now);

  return jsonb_build_object(
    'missionId', p_mission_id,
    'missionStatus', v_next_status,
    'missionVersion', v_mission.version,
    'decision', p_decision,
    'approvalId', v_approval_id,
    'decidedAt', v_now
  );
end;
$decide_approval$;

grant create on schema public to happy_mission_approval_rpc_owner_v2;
alter function public.list_authenticated_mission_approvals(uuid,uuid,integer)
  owner to happy_mission_approval_rpc_owner_v2;
alter function public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)
  owner to happy_mission_approval_rpc_owner_v2;
revoke create on schema public from happy_mission_approval_rpc_owner_v2;

revoke all on function public.list_authenticated_mission_approvals(uuid,uuid,integer)
  from public, anon, service_role;
revoke all on function public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)
  from public, anon, service_role;
grant execute on function public.list_authenticated_mission_approvals(uuid,uuid,integer)
  to authenticated;
grant execute on function public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)
  to authenticated;

do $assert$
declare
  v_role record;
  v_list_owner text;
  v_decide_owner text;
begin
  select rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls
    into v_role from pg_catalog.pg_roles where rolname='happy_mission_approval_rpc_owner_v2';
  select pg_catalog.pg_get_userbyid(proowner) into v_list_owner
    from pg_catalog.pg_proc
   where oid='public.list_authenticated_mission_approvals(uuid,uuid,integer)'::regprocedure;
  select pg_catalog.pg_get_userbyid(proowner) into v_decide_owner
    from pg_catalog.pg_proc
   where oid='public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)'::regprocedure;

  if v_role is null
     or v_role.rolcanlogin or v_role.rolsuper or v_role.rolcreatedb
     or v_role.rolcreaterole or v_role.rolinherit or v_role.rolreplication
     or v_role.rolbypassrls
     or v_list_owner <> 'happy_mission_approval_rpc_owner_v2'
     or v_decide_owner <> 'happy_mission_approval_rpc_owner_v2'
     or not has_function_privilege('authenticated',
       'public.list_authenticated_mission_approvals(uuid,uuid,integer)','EXECUTE')
     or not has_function_privilege('authenticated',
       'public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)','EXECUTE')
     or has_function_privilege('anon',
       'public.list_authenticated_mission_approvals(uuid,uuid,integer)','EXECUTE')
     or has_function_privilege('service_role',
       'public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)','EXECUTE')
     or has_table_privilege('authenticated','public.happy_tenant_records','INSERT')
     or has_table_privilege('authenticated','public.happy_tenant_records','UPDATE')
     or has_column_privilege('happy_mission_approval_rpc_owner_v2','public.happy_tenant_records','user_id','UPDATE')
     or has_column_privilege('happy_mission_approval_rpc_owner_v2','public.happy_tenant_records','organization_id','UPDATE')
     or has_column_privilege('happy_mission_approval_rpc_owner_v2','public.happy_tenant_records','workspace_id','UPDATE')
     or has_table_privilege('happy_mission_approval_rpc_owner_v2','private.organization_memberships','UPDATE')
     or has_table_privilege('happy_mission_approval_rpc_owner_v2','private.workspace_memberships','UPDATE') then
    raise exception 'Mission approval RPC owner/privilege boundary mismatch';
  end if;
end
$assert$;

commit;
