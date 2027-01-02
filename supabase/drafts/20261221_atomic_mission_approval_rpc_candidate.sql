-- HAPPY atomic mission-graph founder approval RPC candidate.
-- STATUS: DESIGN ONLY. NOT AN ORDERED MIGRATION. DO NOT APPLY TO HOSTED/SHARED/PRODUCTION.
--
-- Prerequisites:
--   * canonical tenant identity + authenticated JWT accessor
--   * happy_tenant_records schema and atomic mission graph RPC candidate
--   * generic MISSION/TASK CRUD guard
--   * a disposable PostgreSQL 17/Supabase replay with real authenticated JWTs
--
-- One approval decision applies to one complete WAITING_APPROVAL mission graph.
-- The database derives the approver from auth.uid(), rechecks both requester
-- and approver memberships, rejects self-approval, locks the mission and all
-- tasks, and atomically records immutable evidence plus READY/CANCELLED state.
-- This does not dispatch or execute tasks.

begin;

do $role_guard$
declare v_role pg_catalog.pg_roles%rowtype;
begin
  select * into v_role from pg_catalog.pg_roles
   where rolname='happy_mission_approval_rpc_owner';
  if not found then
    create role happy_mission_approval_rpc_owner
      nologin noinherit nosuperuser nocreatedb nocreaterole
      noreplication nobypassrls;
  elsif v_role.rolcanlogin or v_role.rolsuper or v_role.rolcreatedb
     or v_role.rolcreaterole or v_role.rolreplication
     or v_role.rolbypassrls or v_role.rolinherit then
    raise exception 'Existing happy_mission_approval_rpc_owner has unsafe attributes';
  end if;
end
$role_guard$;

grant happy_mission_approval_rpc_owner to postgres;
grant usage on schema public, private to happy_mission_approval_rpc_owner;
grant execute on function private.happy_current_authenticated_user_id()
  to happy_mission_approval_rpc_owner;

-- This helper is callable only by the NOLOGIN function owner. It intentionally
-- checks the live founder role in both canonical membership tables.
create or replace function private.happy_is_active_mission_approver_scope(
  p_organization_id uuid,
  p_workspace_id uuid
)
returns boolean
language sql stable security definer
set search_path=pg_catalog
as $approver_scope$
  select exists (
    select 1
      from private.organizations o
      join private.workspaces w
        on w.organization_id=o.organization_id
      join private.organization_memberships om
        on om.organization_id=o.organization_id
      join private.workspace_memberships wm
        on wm.organization_id=w.organization_id
       and wm.workspace_id=w.workspace_id
       and wm.user_id=om.user_id
     where o.organization_id=p_organization_id
       and w.workspace_id=p_workspace_id
       and o.status='ACTIVE' and w.status='ACTIVE'
       and om.user_id=private.happy_current_authenticated_user_id()
       and om.status='ACTIVE' and om.role='FOUNDER'
       and wm.status='ACTIVE' and wm.role in ('FOUNDER','ADMIN','OWNER')
  );
$approver_scope$;

grant select on private.organizations, private.workspaces,
  private.organization_memberships, private.workspace_memberships
  to happy_mission_approval_rpc_owner;
-- UPDATE is granted only so FOR UPDATE can lock membership rows. The RLS
-- policies below make all actual identity-table UPDATE attempts fail.
grant update (status) on private.organizations, private.workspaces,
  private.organization_memberships, private.workspace_memberships
  to happy_mission_approval_rpc_owner;

do $identity_lock_policies$
declare t text;
begin
  foreach t in array array[
    'organizations','workspaces','organization_memberships','workspace_memberships'
  ] loop
    execute format(
      'drop policy if exists happy_mission_approval_owner_select on private.%I',t
    );
    execute format(
      'create policy happy_mission_approval_owner_select on private.%I for select to happy_mission_approval_rpc_owner using (true)',t
    );
    execute format(
      'drop policy if exists happy_mission_approval_owner_lock on private.%I',t
    );
    execute format(
      'create policy happy_mission_approval_owner_lock on private.%I for update to happy_mission_approval_rpc_owner using (true) with check (false)',t
    );
  end loop;
end
$identity_lock_policies$;

create table if not exists private.mission_approval_events (
  organization_id uuid not null,
  workspace_id uuid not null,
  mission_id text not null check (length(btrim(mission_id))>0),
  requester_user_id uuid not null references auth.users(id) on delete restrict,
  approver_user_id uuid not null references auth.users(id) on delete restrict,
  decision text not null check (decision in ('APPROVED','REJECTED')),
  reason text not null check (length(btrim(reason)) between 1 and 1000),
  mission_version_before bigint not null check (mission_version_before>=1),
  mission_version_after bigint not null check (mission_version_after=mission_version_before+1),
  occurred_at timestamptz not null,
  constraint happy_mission_approval_events_pk
    primary key (organization_id,workspace_id,mission_id),
  constraint happy_mission_approval_no_self
    check (requester_user_id<>approver_user_id)
);

alter table private.mission_approval_events enable row level security;
revoke all on private.mission_approval_events from public,anon,authenticated,service_role;
grant insert (
  organization_id,workspace_id,mission_id,requester_user_id,approver_user_id,
  decision,reason,mission_version_before,mission_version_after,occurred_at
) on private.mission_approval_events to happy_mission_approval_rpc_owner;

create or replace function private.reject_mission_approval_event_mutation()
returns trigger
language plpgsql
set search_path=pg_catalog
as $immutable_event$
begin
  raise exception 'MISSION_APPROVAL_EVIDENCE_IS_APPEND_ONLY';
end;
$immutable_event$;

drop trigger if exists happy_mission_approval_event_immutable
  on private.mission_approval_events;
create trigger happy_mission_approval_event_immutable
before update or delete on private.mission_approval_events
for each row execute function private.reject_mission_approval_event_mutation();

drop policy if exists happy_mission_approval_event_insert
  on private.mission_approval_events;
create policy happy_mission_approval_event_insert
  on private.mission_approval_events
  for insert to happy_mission_approval_rpc_owner
  with check (
    approver_user_id=private.happy_current_authenticated_user_id()
    and private.happy_is_active_mission_approver_scope(organization_id,workspace_id)
    and exists (
      select 1 from public.happy_tenant_records m
       where m.organization_id=mission_approval_events.organization_id
         and m.workspace_id=mission_approval_events.workspace_id
         and m.user_id=mission_approval_events.requester_user_id
         and m.entity_type='MISSION'
         and m.record_id=mission_approval_events.mission_id
         and m.version=mission_approval_events.mission_version_after
         and m.data->>'status' =
           case mission_approval_events.decision
             when 'APPROVED' then 'READY'
             when 'REJECTED' then 'CANCELLED'
           end
    )
  );

-- Founder approval can read only mission/task rows in an active founder scope.
-- It can update a different user's WAITING_APPROVAL mission to READY/CANCELLED.
-- For rejection it may cancel only that mission's still-PENDING tasks.
grant select on public.happy_tenant_records to happy_mission_approval_rpc_owner;
grant update (data,version,updated_at)
  on public.happy_tenant_records to happy_mission_approval_rpc_owner;

drop policy if exists happy_tenant_records_mission_approval_select
  on public.happy_tenant_records;
create policy happy_tenant_records_mission_approval_select
  on public.happy_tenant_records
  for select to happy_mission_approval_rpc_owner
  using (
    entity_type in ('MISSION','TASK')
    and user_id<>private.happy_current_authenticated_user_id()
    and private.happy_is_active_mission_approver_scope(organization_id,workspace_id)
  );

drop policy if exists happy_tenant_records_mission_approval_mission_update
  on public.happy_tenant_records;
create policy happy_tenant_records_mission_approval_mission_update
  on public.happy_tenant_records
  for update to happy_mission_approval_rpc_owner
  using (
    entity_type='MISSION'
    and user_id<>private.happy_current_authenticated_user_id()
    and data->>'status'='WAITING_APPROVAL'
    and private.happy_is_active_mission_approver_scope(organization_id,workspace_id)
  )
  with check (
    entity_type='MISSION'
    and user_id<>private.happy_current_authenticated_user_id()
    and data->>'status' in ('READY','CANCELLED')
    and private.happy_is_active_mission_approver_scope(organization_id,workspace_id)
  );

drop policy if exists happy_tenant_records_mission_approval_task_update
  on public.happy_tenant_records;
create policy happy_tenant_records_mission_approval_task_update
  on public.happy_tenant_records
  for update to happy_mission_approval_rpc_owner
  using (
    entity_type='TASK'
    and user_id<>private.happy_current_authenticated_user_id()
    and data->>'status'='PENDING'
    and private.happy_is_active_mission_approver_scope(organization_id,workspace_id)
    and exists (
      select 1 from public.happy_tenant_records m
       where m.organization_id=happy_tenant_records.organization_id
         and m.workspace_id=happy_tenant_records.workspace_id
         and m.user_id=happy_tenant_records.user_id
         and m.entity_type='MISSION'
         and m.record_id=happy_tenant_records.data->>'missionId'
         and m.data->>'status'='WAITING_APPROVAL'
    )
  )
  with check (
    entity_type='TASK'
    and user_id<>private.happy_current_authenticated_user_id()
    and data->>'status'='CANCELLED'
    and private.happy_is_active_mission_approver_scope(organization_id,workspace_id)
  );

grant create on schema private to happy_mission_approval_rpc_owner;
alter function private.happy_is_active_mission_approver_scope(uuid,uuid)
  owner to happy_mission_approval_rpc_owner;
revoke all on function private.happy_is_active_mission_approver_scope(uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function private.happy_is_active_mission_approver_scope(uuid,uuid)
  to happy_mission_approval_rpc_owner;
revoke all on function private.reject_mission_approval_event_mutation()
  from public,anon,authenticated,service_role;
revoke create on schema private from happy_mission_approval_rpc_owner;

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
set search_path=pg_catalog
as $decide_mission$
declare
  v_approver uuid := private.happy_current_authenticated_user_id();
  v_requester uuid;
  v_org_status text;
  v_workspace_status text;
  v_member record;
  v_requester_org_active boolean := false;
  v_approver_org_active boolean := false;
  v_requester_workspace_active boolean := false;
  v_approver_workspace_active boolean := false;
  v_approver_org_role text;
  v_approver_workspace_role text;
  v_mission public.happy_tenant_records%rowtype;
  v_task public.happy_tenant_records%rowtype;
  v_task_ids text[];
  v_task_count integer := 0;
  v_now timestamptz := clock_timestamp();
  v_next_status text;
  v_new_version bigint;
begin
  if v_approver is null
     or p_decision is null
     or p_organization_id is null or p_workspace_id is null
     or p_mission_id is null or length(btrim(p_mission_id))=0
     or p_expected_mission_version is null or p_expected_mission_version<1
     or p_decision not in ('APPROVED','REJECTED')
     or p_reason is null or length(btrim(p_reason)) not between 1 and 1000 then
    raise exception 'INVALID_MISSION_APPROVAL_INPUT' using errcode='22023';
  end if;

  -- Lock order matches tenant persistence: organization, workspace,
  -- memberships (stable user order), mission, then tasks (stable record order).
  select status into v_org_status
    from private.organizations
   where organization_id=p_organization_id
   for share;
  if not found or v_org_status is distinct from 'ACTIVE' then
    raise exception 'MISSION_APPROVAL_SCOPE_DENIED' using errcode='42501';
  end if;

  select status into v_workspace_status
    from private.workspaces
   where organization_id=p_organization_id and workspace_id=p_workspace_id
   for share;
  if not found or v_workspace_status is distinct from 'ACTIVE' then
    raise exception 'MISSION_APPROVAL_SCOPE_DENIED' using errcode='42501';
  end if;

  select user_id into v_requester
    from public.happy_tenant_records
   where organization_id=p_organization_id and workspace_id=p_workspace_id
     and entity_type='MISSION' and record_id=p_mission_id;
  if not found or v_requester is null or v_requester=v_approver then
    raise exception 'MISSION_APPROVAL_NOT_AUTHORIZED' using errcode='42501';
  end if;

  for v_member in
    select user_id,status,role
      from private.organization_memberships
     where organization_id=p_organization_id
       and user_id in (v_requester,v_approver)
     order by user_id
     for update
  loop
    if v_member.user_id=v_requester then
      v_requester_org_active := v_member.status='ACTIVE';
    elsif v_member.user_id=v_approver then
      v_approver_org_active := v_member.status='ACTIVE';
      v_approver_org_role := v_member.role;
    end if;
  end loop;

  for v_member in
    select user_id,status,role
      from private.workspace_memberships
     where organization_id=p_organization_id and workspace_id=p_workspace_id
       and user_id in (v_requester,v_approver)
     order by user_id
     for update
  loop
    if v_member.user_id=v_requester then
      v_requester_workspace_active := v_member.status='ACTIVE';
    elsif v_member.user_id=v_approver then
      v_approver_workspace_active := v_member.status='ACTIVE';
      v_approver_workspace_role := v_member.role;
    end if;
  end loop;

  if not v_requester_org_active or not v_requester_workspace_active
     or not v_approver_org_active or not v_approver_workspace_active
     or v_approver_org_role is distinct from 'FOUNDER'
     or not coalesce(v_approver_workspace_role in ('FOUNDER','ADMIN','OWNER'),false) then
    raise exception 'MISSION_APPROVAL_NOT_AUTHORIZED' using errcode='42501';
  end if;

  select * into v_mission
    from public.happy_tenant_records
   where organization_id=p_organization_id and workspace_id=p_workspace_id
     and user_id=v_requester and entity_type='MISSION' and record_id=p_mission_id
   for update;
  if not found then
    raise exception 'MISSION_APPROVAL_NOT_FOUND' using errcode='P0002';
  end if;
  if v_mission.version<>p_expected_mission_version then
    raise exception 'MISSION_APPROVAL_VERSION_CONFLICT' using errcode='40001';
  end if;
  if v_mission.data->>'status' is distinct from 'WAITING_APPROVAL'
     or jsonb_typeof(v_mission.data->'taskIds') is distinct from 'array'
     or jsonb_typeof(v_mission.data->'completedTaskIds') is distinct from 'array'
     or jsonb_typeof(v_mission.data->'failedTaskIds') is distinct from 'array'
     or jsonb_typeof(v_mission.data->'blockedTaskIds') is distinct from 'array'
     or jsonb_array_length(v_mission.data->'taskIds')<1
     or jsonb_array_length(v_mission.data->'completedTaskIds')<>0
     or jsonb_array_length(v_mission.data->'failedTaskIds')<>0
     or jsonb_array_length(v_mission.data->'blockedTaskIds')<>0
     or coalesce((v_mission.data->>'progressPercent')::integer,-1)<>0 then
    raise exception 'MISSION_NOT_AWAITING_APPROVAL' using errcode='55000';
  end if;

  select array_agg(value order by value)
    into v_task_ids
    from jsonb_array_elements_text(v_mission.data->'taskIds') ids(value);
  if v_task_ids is null
     or cardinality(v_task_ids)<>(
       select count(distinct value)
         from jsonb_array_elements_text(v_mission.data->'taskIds') ids(value)
     ) then
    raise exception 'MISSION_TASK_GRAPH_INVALID' using errcode='22023';
  end if;

  -- Lock every task in deterministic order and require a complete untouched
  -- graph. No task can begin while this approval transaction is deciding.
  for v_task in
    select *
      from public.happy_tenant_records
     where organization_id=p_organization_id and workspace_id=p_workspace_id
       and user_id=v_requester and entity_type='TASK'
       and record_id=any(v_task_ids)
     order by record_id
     for update
  loop
    v_task_count := v_task_count+1;
    if v_task.data->>'missionId' is distinct from p_mission_id
       or v_task.data->>'status' is distinct from 'PENDING' then
      raise exception 'MISSION_TASK_GRAPH_NOT_PENDING' using errcode='55000';
    end if;
  end loop;
  if v_task_count<>cardinality(v_task_ids) then
    raise exception 'MISSION_TASK_GRAPH_INCOMPLETE' using errcode='55000';
  end if;

  v_next_status := case p_decision
    when 'APPROVED' then 'READY'
    else 'CANCELLED'
  end;

  if p_decision='REJECTED' then
    update public.happy_tenant_records
       set data=jsonb_set(
             jsonb_set(data,'{status}','"CANCELLED"'::jsonb),
             '{updatedAt}',to_jsonb(v_now::text)
           ),
           version=version+1,
           updated_at=v_now
     where organization_id=p_organization_id and workspace_id=p_workspace_id
       and user_id=v_requester and entity_type='TASK'
       and record_id=any(v_task_ids) and data->>'status'='PENDING';
    get diagnostics v_task_count=row_count;
    if v_task_count<>cardinality(v_task_ids) then
      raise exception 'MISSION_TASK_GRAPH_CANCEL_INCOMPLETE' using errcode='40001';
    end if;
  end if;

  update public.happy_tenant_records
     set data=jsonb_set(
           jsonb_set(v_mission.data,'{status}',to_jsonb(v_next_status)),
           '{updatedAt}',to_jsonb(v_now::text)
         ),
         version=version+1,
         updated_at=v_now
   where organization_id=p_organization_id and workspace_id=p_workspace_id
     and user_id=v_requester and entity_type='MISSION'
     and record_id=p_mission_id and version=p_expected_mission_version
     and data->>'status'='WAITING_APPROVAL';
  if not found then
    raise exception 'MISSION_APPROVAL_VERSION_CONFLICT' using errcode='40001';
  end if;
  v_new_version := p_expected_mission_version+1;

  insert into private.mission_approval_events(
    organization_id,workspace_id,mission_id,requester_user_id,approver_user_id,
    decision,reason,mission_version_before,mission_version_after,occurred_at
  ) values (
    p_organization_id,p_workspace_id,p_mission_id,v_requester,v_approver,
    p_decision,btrim(p_reason),p_expected_mission_version,v_new_version,v_now
  );

  return jsonb_build_object(
    'missionId',p_mission_id,
    'status',v_next_status,
    'version',v_new_version,
    'decision',p_decision,
    'decidedAt',v_now
  );
end;
$decide_mission$;


-- Read-only founder inbox. It exposes only other users' WAITING_APPROVAL
-- missions in the caller's active founder scope, with a complete pending graph.
create or replace function public.list_authenticated_mission_approvals(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_limit integer default 50
)
returns jsonb
language plpgsql
security definer
set search_path=pg_catalog
as $list_mission_approvals$
declare
  v_actor uuid := private.happy_current_authenticated_user_id();
  v_mission public.happy_tenant_records%rowtype;
  v_task_ids text[];
  v_tasks jsonb;
  v_task_count integer;
  v_seen integer := 0;
  v_has_more boolean := false;
  v_missions jsonb := '[]'::jsonb;
begin
  if v_actor is null or p_organization_id is null or p_workspace_id is null
     or p_limit is null or p_limit<1 or p_limit>100 then
    raise exception 'INVALID_MISSION_APPROVAL_INBOX_INPUT' using errcode='22023';
  end if;
  if not private.happy_is_active_mission_approver_scope(p_organization_id,p_workspace_id) then
    raise exception 'MISSION_APPROVAL_NOT_AUTHORIZED' using errcode='42501';
  end if;

  for v_mission in
    select m.*
      from public.happy_tenant_records m
     where m.organization_id=p_organization_id
       and m.workspace_id=p_workspace_id
       and m.entity_type='MISSION'
       and m.user_id<>v_actor
       and m.data->>'status'='WAITING_APPROVAL'
       and exists (
         select 1 from private.organization_memberships om
         join private.workspace_memberships wm
           on wm.organization_id=om.organization_id
          and wm.workspace_id=p_workspace_id and wm.user_id=om.user_id
         where om.organization_id=p_organization_id
           and om.user_id=m.user_id
           and om.status='ACTIVE' and wm.status='ACTIVE'
       )
     order by m.updated_at desc,m.record_id
     limit p_limit+1
  loop
    v_seen := v_seen+1;
    if v_seen>p_limit then
      v_has_more := true;
      exit;
    end if;

    if jsonb_typeof(v_mission.data->'taskIds') is distinct from 'array'
       or jsonb_array_length(v_mission.data->'taskIds')<1 then
      raise exception 'MISSION_APPROVAL_GRAPH_INCOMPLETE' using errcode='55000';
    end if;
    select array_agg(value order by value)
      into v_task_ids
      from jsonb_array_elements_text(v_mission.data->'taskIds') ids(value);
    if v_task_ids is null or cardinality(v_task_ids)<>(
      select count(distinct value)
        from jsonb_array_elements_text(v_mission.data->'taskIds') ids(value)
    ) then
      raise exception 'MISSION_APPROVAL_GRAPH_INVALID' using errcode='55000';
    end if;

    select coalesce(jsonb_agg(t.data order by t.record_id),'[]'::jsonb),count(*)
      into v_tasks,v_task_count
      from public.happy_tenant_records t
     where t.organization_id=p_organization_id
       and t.workspace_id=p_workspace_id
       and t.user_id=v_mission.user_id
       and t.entity_type='TASK'
       and t.record_id=any(v_task_ids)
       and t.data->>'missionId'=v_mission.record_id
       and t.data->>'status'='PENDING';
    if v_task_count<>cardinality(v_task_ids) then
      raise exception 'MISSION_APPROVAL_GRAPH_INCOMPLETE' using errcode='55000';
    end if;

    v_missions := v_missions || jsonb_build_array(jsonb_build_object(
      'mission',v_mission.data,
      'missionId',v_mission.record_id,
      'requesterUserId',v_mission.user_id,
      'version',v_mission.version,
      'updatedAt',v_mission.updated_at,
      'tasks',v_tasks
    ));
  end loop;

  return jsonb_build_object(
    'missions',v_missions,
    'count',jsonb_array_length(v_missions),
    'limit',p_limit,
    'hasMore',v_has_more
  );
end;
$list_mission_approvals$;

grant create on schema public to happy_mission_approval_rpc_owner;
alter function public.decide_authenticated_mission_approval(
  uuid,uuid,text,bigint,text,text
) owner to happy_mission_approval_rpc_owner;
alter function public.list_authenticated_mission_approvals(uuid,uuid,integer)
  owner to happy_mission_approval_rpc_owner;
revoke create on schema public from happy_mission_approval_rpc_owner;

revoke all on function public.decide_authenticated_mission_approval(
  uuid,uuid,text,bigint,text,text
) from public,anon,authenticated,service_role;
grant execute on function public.decide_authenticated_mission_approval(
  uuid,uuid,text,bigint,text,text
) to authenticated;
revoke all on function public.list_authenticated_mission_approvals(uuid,uuid,integer)
  from public,anon,authenticated,service_role;
grant execute on function public.list_authenticated_mission_approvals(uuid,uuid,integer)
  to authenticated;

do $assertions$
begin
  if not has_function_privilege(
    'authenticated',
    'public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)',
    'EXECUTE'
  ) or has_function_privilege(
    'anon',
    'public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)',
    'EXECUTE'
  ) or has_function_privilege(
    'service_role',
    'public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)',
    'EXECUTE'
  ) then
    raise exception 'Mission approval RPC execute ACL mismatch';
  end if;

  if not has_function_privilege(
    'authenticated',
    'public.list_authenticated_mission_approvals(uuid,uuid,integer)',
    'EXECUTE'
  ) or has_function_privilege(
    'anon',
    'public.list_authenticated_mission_approvals(uuid,uuid,integer)',
    'EXECUTE'
  ) or has_function_privilege(
    'service_role',
    'public.list_authenticated_mission_approvals(uuid,uuid,integer)',
    'EXECUTE'
  ) then
    raise exception 'Mission approval inbox RPC execute ACL mismatch';
  end if;

  if has_table_privilege('happy_mission_approval_rpc_owner',
       'private.mission_approval_events','UPDATE')
     or has_table_privilege('happy_mission_approval_rpc_owner',
       'private.mission_approval_events','DELETE')
     or has_table_privilege('happy_mission_approval_rpc_owner',
       'public.happy_tenant_records','DELETE')
     or has_schema_privilege('happy_mission_approval_rpc_owner','public','CREATE')
     or has_schema_privilege('happy_mission_approval_rpc_owner','private','CREATE') then
    raise exception 'Mission approval owner retained excess privileges';
  end if;

  if has_column_privilege('happy_mission_approval_rpc_owner',
       'public.happy_tenant_records','organization_id','UPDATE')
     or has_column_privilege('happy_mission_approval_rpc_owner',
       'public.happy_tenant_records','workspace_id','UPDATE')
     or has_column_privilege('happy_mission_approval_rpc_owner',
       'public.happy_tenant_records','user_id','UPDATE')
     or has_column_privilege('happy_mission_approval_rpc_owner',
       'public.happy_tenant_records','entity_type','UPDATE')
     or has_column_privilege('happy_mission_approval_rpc_owner',
       'public.happy_tenant_records','record_id','UPDATE') then
    raise exception 'Mission approval owner can mutate tenant identity columns';
  end if;

  if exists (
    select 1
      from pg_catalog.pg_auth_members m
      join pg_catalog.pg_roles granted on granted.oid=m.roleid
      join pg_catalog.pg_roles member on member.oid=m.member
     where granted.rolname='happy_mission_approval_rpc_owner'
       and (member.rolname in ('anon','authenticated','service_role','authenticator')
         or member.rolname like 'happy_worker_%')
  ) then
    raise exception 'API or worker role is a member of mission approval owner';
  end if;
end
$assertions$;


-- The canonical migration owns the authenticated RPCs with the hardened
-- v2 role. The local integration harness restores that owner after replaying
-- this candidate, so the append-only ledger must authorize that exact role.
grant execute on function private.happy_is_active_mission_approver_scope(uuid,uuid)
  to happy_mission_approval_rpc_owner_v2;
grant select on public.happy_tenant_records to happy_mission_approval_rpc_owner_v2;
grant insert (
  organization_id,workspace_id,mission_id,requester_user_id,approver_user_id,
  decision,reason,mission_version_before,mission_version_after,occurred_at
) on private.mission_approval_events to happy_mission_approval_rpc_owner_v2;
drop policy if exists happy_tenant_records_mission_approval_select_v2
  on public.happy_tenant_records;
create policy happy_tenant_records_mission_approval_select_v2
  on public.happy_tenant_records
  for select to happy_mission_approval_rpc_owner_v2
  using (
    entity_type in ('MISSION','TASK')
    and user_id<>private.happy_current_authenticated_user_id()
    and private.happy_is_active_mission_approver_scope(organization_id,workspace_id)
  );
drop policy if exists happy_mission_approval_event_insert_v2
  on private.mission_approval_events;
create policy happy_mission_approval_event_insert_v2
  on private.mission_approval_events
  for insert to happy_mission_approval_rpc_owner_v2
  with check (
    approver_user_id=private.happy_current_authenticated_user_id()
    and private.happy_is_active_mission_approver_scope(organization_id,workspace_id)
    and exists (
      select 1 from public.happy_tenant_records m
       where m.organization_id=mission_approval_events.organization_id
         and m.workspace_id=mission_approval_events.workspace_id
         and m.user_id=mission_approval_events.requester_user_id
         and m.entity_type='MISSION'
         and m.record_id=mission_approval_events.mission_id
         and m.version=mission_approval_events.mission_version_after
         and m.data->>'status' =
           case mission_approval_events.decision
             when 'APPROVED' then 'READY'
             when 'REJECTED' then 'CANCELLED'
           end
    )
  );


commit;
