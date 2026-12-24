-- HAPPY atomic mission-graph RPC owner and least-privilege ACL candidate.
-- STATUS: DESIGN ONLY. NOT AN ORDERED MIGRATION. DO NOT APPLY TO HOSTED/SHARED/PRODUCTION.
--
-- Prerequisites: canonical tenant identity baseline, tenant persistence schema,
-- tenant scope owner/helper grants, authenticated JWT subject accessor, and
-- tenant-record RLS policies have been reviewed and replayed in a disposable
-- PostgreSQL 17/Supabase environment.
--
-- Uses a dedicated mission-graph NOLOGIN owner, separate from the broader
-- tenant CRUD RPC owner. It receives SELECT, INSERT, and narrowly scoped UPDATE
-- only; it receives no DELETE, no direct tenant identity table access, and no
-- BYPASSRLS. The existing tenant lock helper performs membership locking under
-- its separately reviewed owner and is callable only by this function owner.
--
-- These RPCs are callable only by authenticated JWT users. No direct client
-- table DML, service-role grant, worker identity, or tenant bypass is introduced.

begin;

do $role_guard$
declare
  v_role pg_catalog.pg_roles%rowtype;
begin
  select * into v_role
    from pg_catalog.pg_roles
   where rolname = 'happy_mission_graph_rpc_owner';

  if not found then
    create role happy_mission_graph_rpc_owner
      nologin noinherit nosuperuser nocreatedb nocreaterole
      noreplication nobypassrls;
  elsif v_role.rolcanlogin
     or v_role.rolsuper
     or v_role.rolcreatedb
     or v_role.rolcreaterole
     or v_role.rolreplication
     or v_role.rolbypassrls
     or v_role.rolinherit then
    raise exception 'Existing happy_mission_graph_rpc_owner has unsafe attributes';
  end if;
end
$role_guard$;

-- Trusted database administrator membership is used only for ownership transfer.
grant happy_mission_graph_rpc_owner to postgres;
grant usage on schema public, private to happy_mission_graph_rpc_owner;

-- The JWT subject accessor is non-exposed and returns only auth.uid().
grant execute on function private.happy_current_authenticated_user_id()
  to happy_mission_graph_rpc_owner;
-- Membership is locked by the existing SECURITY DEFINER helper, owned by the
-- tenant-scope owner. The mission owner receives EXECUTE, not identity-table DML.
grant execute on function public.happy_lock_active_tenant_scope(uuid, uuid)
  to happy_mission_graph_rpc_owner;
grant execute on function public.happy_has_active_tenant_scope(uuid, uuid)
  to happy_mission_graph_rpc_owner;

-- A separate RLS boundary for the mission graph owner. It can see/mutate only
-- rows belonging to the authenticated JWT subject and currently active scope.
drop policy if exists happy_tenant_records_mission_graph_owner_select
  on public.happy_tenant_records;
create policy happy_tenant_records_mission_graph_owner_select
  on public.happy_tenant_records
  for select to happy_mission_graph_rpc_owner
  using (
    user_id = private.happy_current_authenticated_user_id()
    and entity_type in ('MISSION','TASK','VERIFICATION_REQUEST','VERIFICATION','EVIDENCE')
    and public.happy_has_active_tenant_scope(organization_id, workspace_id)
  );

drop policy if exists happy_tenant_records_mission_graph_owner_insert
  on public.happy_tenant_records;
create policy happy_tenant_records_mission_graph_owner_insert
  on public.happy_tenant_records
  for insert to happy_mission_graph_rpc_owner
  with check (
    user_id = private.happy_current_authenticated_user_id()
    and entity_type in ('MISSION','TASK')
    and version = 1
    and public.happy_has_active_tenant_scope(organization_id, workspace_id)
  );

drop policy if exists happy_tenant_records_mission_graph_owner_update
  on public.happy_tenant_records;
create policy happy_tenant_records_mission_graph_owner_update
  on public.happy_tenant_records
  for update to happy_mission_graph_rpc_owner
  using (
    user_id = private.happy_current_authenticated_user_id()
    and entity_type in ('MISSION','TASK')
    and public.happy_has_active_tenant_scope(organization_id, workspace_id)
  )
  with check (
    user_id = private.happy_current_authenticated_user_id()
    and entity_type in ('MISSION','TASK')
    and public.happy_has_active_tenant_scope(organization_id, workspace_id)
  );

grant select on public.happy_tenant_records to happy_mission_graph_rpc_owner;
grant insert (
  organization_id, workspace_id, user_id, entity_type, record_id, version, data
) on public.happy_tenant_records to happy_mission_graph_rpc_owner;
grant update (data, version, updated_at)
  on public.happy_tenant_records to happy_mission_graph_rpc_owner;
grant insert (
  organization_id, workspace_id, user_id, actor_user_id,
  mission_id, task_id, from_status, to_status,
  mission_version_before, mission_version_after,
  task_version_before, task_version_after,
  verification_request_id, occurred_at
) on private.mission_task_transition_events to happy_mission_graph_rpc_owner;

drop policy if exists happy_mission_task_transition_event_insert
  on private.mission_task_transition_events;
create policy happy_mission_task_transition_event_insert
  on private.mission_task_transition_events
  for insert to happy_mission_graph_rpc_owner
  with check (
    actor_user_id = private.happy_current_authenticated_user_id()
    and exists (
      select 1 from public.happy_tenant_records m
       where m.organization_id = mission_task_transition_events.organization_id
         and m.workspace_id = mission_task_transition_events.workspace_id
         and m.user_id = mission_task_transition_events.user_id
         and m.entity_type = 'MISSION'
         and m.record_id = mission_task_transition_events.mission_id
         and m.version = mission_task_transition_events.mission_version_after
    )
    and exists (
      select 1 from public.happy_tenant_records t
       where t.organization_id = mission_task_transition_events.organization_id
         and t.workspace_id = mission_task_transition_events.workspace_id
         and t.user_id = mission_task_transition_events.user_id
         and t.entity_type = 'TASK'
         and t.record_id = mission_task_transition_events.task_id
         and t.data->>'missionId' = mission_task_transition_events.mission_id
         and t.version = mission_task_transition_events.task_version_after
         and t.data->>'status' = mission_task_transition_events.to_status
    )
  );

-- PostgreSQL requires CREATE on the target schema for ownership transfer.
-- The privilege is temporary and removed before this transaction commits.
grant create on schema public to happy_mission_graph_rpc_owner;

alter function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  owner to happy_mission_graph_rpc_owner;
alter function public.happy_transition_mission_task_atomic(
  uuid, uuid, text, text, bigint, bigint, jsonb, jsonb, text
) owner to happy_mission_graph_rpc_owner;

revoke create on schema public from happy_mission_graph_rpc_owner;

revoke all on function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.happy_transition_mission_task_atomic(
  uuid, uuid, text, text, bigint, bigint, jsonb, jsonb, text
) from public, anon, authenticated, service_role;

grant execute on function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  to authenticated;
grant execute on function public.happy_transition_mission_task_atomic(
  uuid, uuid, text, text, bigint, bigint, jsonb, jsonb, text
) to authenticated;

do $acl_assertions$
declare
  v_create_owner text;
  v_transition_owner text;
begin
  select pg_catalog.pg_get_userbyid(p.proowner)
    into v_create_owner
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'happy_create_mission_graph';
  select pg_catalog.pg_get_userbyid(p.proowner)
    into v_transition_owner
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'happy_transition_mission_task_atomic';

  if v_create_owner is distinct from 'happy_mission_graph_rpc_owner'
     or v_transition_owner is distinct from 'happy_mission_graph_rpc_owner' then
    raise exception 'Mission graph RPC owner mismatch';
  end if;

  if not has_function_privilege(
       'authenticated',
       'public.happy_create_mission_graph(uuid,uuid,jsonb,jsonb)',
       'EXECUTE'
     )
     or not has_function_privilege(
       'authenticated',
       'public.happy_transition_mission_task_atomic(uuid,uuid,text,text,bigint,bigint,jsonb,jsonb,text)',
       'EXECUTE'
     ) then
    raise exception 'Authenticated mission graph RPC EXECUTE grant missing';
  end if;

  if has_function_privilege('anon',
       'public.happy_create_mission_graph(uuid,uuid,jsonb,jsonb)', 'EXECUTE')
     or has_function_privilege('service_role',
       'public.happy_create_mission_graph(uuid,uuid,jsonb,jsonb)', 'EXECUTE')
     or has_function_privilege('anon',
       'public.happy_transition_mission_task_atomic(uuid,uuid,text,text,bigint,bigint,jsonb,jsonb,text)', 'EXECUTE')
     or has_function_privilege('service_role',
       'public.happy_transition_mission_task_atomic(uuid,uuid,text,text,bigint,bigint,jsonb,jsonb,text)', 'EXECUTE') then
    raise exception 'Mission graph RPC is executable by anon or service_role';
  end if;

  if has_schema_privilege('happy_mission_graph_rpc_owner', 'public', 'CREATE')
     or has_table_privilege('happy_mission_graph_rpc_owner', 'public.happy_tenant_records', 'DELETE')
     or has_table_privilege('happy_mission_graph_rpc_owner', 'public.happy_tenant_records', 'UPDATE') then
    raise exception 'Mission graph owner retained broad schema/table privileges';
  end if;

  if not has_column_privilege('happy_mission_graph_rpc_owner',
       'public.happy_tenant_records', 'data', 'UPDATE')
     or not has_column_privilege('happy_mission_graph_rpc_owner',
       'public.happy_tenant_records', 'version', 'UPDATE')
     or not has_column_privilege('happy_mission_graph_rpc_owner',
       'public.happy_tenant_records', 'updated_at', 'UPDATE')
     or has_column_privilege('happy_mission_graph_rpc_owner',
       'public.happy_tenant_records', 'organization_id', 'UPDATE')
     or has_column_privilege('happy_mission_graph_rpc_owner',
       'public.happy_tenant_records', 'workspace_id', 'UPDATE')
     or has_column_privilege('happy_mission_graph_rpc_owner',
       'public.happy_tenant_records', 'user_id', 'UPDATE') then
    raise exception 'Mission graph owner UPDATE columns are not exact';
  end if;

  if has_table_privilege('happy_mission_graph_rpc_owner',
       'private.mission_task_transition_events', 'UPDATE')
     or has_table_privilege('happy_mission_graph_rpc_owner',
       'private.mission_task_transition_events', 'DELETE') then
    raise exception 'Mission task transition audit is not append-only for RPC owner';
  end if;

  if has_table_privilege('happy_mission_graph_rpc_owner',
       'private.organizations', 'SELECT')
     or has_table_privilege('happy_mission_graph_rpc_owner',
       'private.organization_memberships', 'SELECT')
     or has_table_privilege('authenticated', 'public.happy_tenant_records', 'INSERT')
     or has_table_privilege('authenticated', 'public.happy_tenant_records', 'UPDATE')
     or has_table_privilege('authenticated', 'public.happy_tenant_records', 'DELETE') then
    raise exception 'Mission graph or authenticated role has unexpected direct table access';
  end if;
end
$acl_assertions$;

commit;
