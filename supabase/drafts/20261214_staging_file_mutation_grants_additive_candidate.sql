-- Staging-compatible additive FILE mutation approval chain.
-- This migration assumes canonical tenant and authenticated execution-request
-- migrations have already been applied. No core tenant tables are recreated.

-- Additive staging candidate. Requires the canonical tenant and execution
-- request schema already present; it never creates or replaces those core tables.
do $preflight$
begin
  if to_regclass('private.organizations') is null
     or to_regclass('private.workspaces') is null
     or to_regclass('private.organization_memberships') is null
     or to_regclass('private.workspace_memberships') is null
     or to_regclass('private.execution_requests') is null then
    raise exception 'canonical tenant/execution request schema is incomplete';
  end if;
  if to_regprocedure('private.happy_is_active_founder_approval_scope(uuid,uuid)') is null
     or to_regprocedure('public.decide_authenticated_execution_request(text,text,text)') is null
     or to_regprocedure('auth.uid()') is null then
    raise exception 'required authenticated tenant/approval RPC helpers are missing';
  end if;
  if not exists (
    select 1 from information_schema.columns
     where table_schema='private' and table_name='execution_requests'
       and column_name in ('input_digest','target_reference','capability','action','required_approval_role','requires_approval')
     group by table_name having count(distinct column_name)=6
  ) then
    raise exception 'execution request immutable envelope columns are incomplete';
  end if;
  if not exists (
    select 1 from pg_roles
     where rolname='happy_execution_request_decision_rpc_owner'
       and rolcanlogin=false and rolbypassrls=false
  ) then
    raise exception 'founder decision owner must be NOLOGIN NOBYPASSRLS';
  end if;
end
$preflight$;


create table if not exists private.file_mutation_approval_grants (
  grant_id uuid primary key,
  request_id text not null references private.execution_requests(request_id) on delete restrict,
  task_id text not null,
  mission_id text not null,
  requester_user_id uuid not null references auth.users(id) on delete restrict,
  executor_user_id uuid not null references auth.users(id) on delete restrict,
  approver_user_id uuid not null references auth.users(id) on delete restrict,
  organization_id uuid not null,
  workspace_id uuid not null,
  target_entity_type text not null check (target_entity_type = 'FILE'),
  target_entity_id text not null,
  operation text not null check (operation in ('CREATE','MODIFY','COPY','MOVE','RENAME','DELETE')),
  source_path text not null,
  destination_path text,
  input_digest text not null check (input_digest ~ '^[0-9a-f]{64}$'),
  required_role text not null check (required_role in ('FOUNDER','ADMIN')),
  status text not null check (status in ('PENDING','APPROVED','REJECTED','REVOKED','EXPIRED','CONSUMED')),
  expires_at timestamptz not null,
  decided_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  constraint file_grant_no_self_approval check (requester_user_id <> approver_user_id),
  constraint file_grant_decision_consistency check (
    (status = 'PENDING' and decided_at is null) or
    (status in ('APPROVED','REJECTED','REVOKED','EXPIRED','CONSUMED') and decided_at is not null)
  ),
  constraint file_grant_consumption_consistency check (
    (status = 'CONSUMED' and consumed_at is not null) or
    (status <> 'CONSUMED' and consumed_at is null)
  ),
  foreign key (organization_id, workspace_id)
    references private.workspaces(organization_id, workspace_id) on delete restrict
);

create table if not exists private.file_mutation_approval_events (
  event_id uuid primary key default gen_random_uuid(),
  grant_id uuid not null references private.file_mutation_approval_grants(grant_id) on delete restrict,
  actor_user_id uuid not null references auth.users(id) on delete restrict,
  event_type text not null check (event_type in ('CONSUMED')),
  occurred_at timestamptz not null,
  unique (grant_id, event_type)
);


-- Immutable approval binding and monotonic state transitions. The only
-- APPROVED -> CONSUMED path is the transactional SECURITY DEFINER RPC below.
create or replace function private.guard_file_mutation_grant_update()
returns trigger
language plpgsql
set search_path = pg_catalog
as $guard$
begin
  if row(
    new.request_id, new.task_id, new.mission_id, new.requester_user_id,
    new.executor_user_id, new.approver_user_id, new.organization_id,
    new.workspace_id, new.target_entity_type, new.target_entity_id,
    new.operation, new.source_path, new.destination_path, new.input_digest,
    new.required_role, new.expires_at, new.created_at
  ) is distinct from row(
    old.request_id, old.task_id, old.mission_id, old.requester_user_id,
    old.executor_user_id, old.approver_user_id, old.organization_id,
    old.workspace_id, old.target_entity_type, old.target_entity_id,
    old.operation, old.source_path, old.destination_path, old.input_digest,
    old.required_role, old.expires_at, old.created_at
  ) then
    raise exception 'FILE approval grant binding is immutable';
  end if;

  if old.status <> 'PENDING'
     and new.decided_at is distinct from old.decided_at then
    raise exception 'FILE approval decision timestamp is immutable';
  end if;

  if old.status = 'PENDING'
     and new.status in ('APPROVED','REJECTED','REVOKED','EXPIRED')
     and new.decided_at is not null
     and new.consumed_at is null then
    return new;
  end if;

  if old.status = 'APPROVED'
     and new.status in ('REVOKED','EXPIRED')
     and new.decided_at is not null
     and new.consumed_at is null then
    return new;
  end if;

  if old.status = 'APPROVED'
     and new.status = 'CONSUMED'
     and new.decided_at is not null
     and new.consumed_at is not null then
    return new;
  end if;

  raise exception 'Invalid FILE approval grant state transition';
end;
$guard$;

create or replace function private.guard_file_mutation_grant_insert()
returns trigger
language plpgsql
set search_path = pg_catalog
as $insert_guard$
begin
  if new.status <> 'PENDING'
     or new.decided_at is not null
     or new.consumed_at is not null then
    raise exception 'FILE approval grants must be created in PENDING state';
  end if;
  return new;
end;
$insert_guard$;

drop trigger if exists file_mutation_grant_guard_insert on private.file_mutation_approval_grants;
create trigger file_mutation_grant_guard_insert
before insert on private.file_mutation_approval_grants
for each row execute function private.guard_file_mutation_grant_insert();

drop trigger if exists file_mutation_grant_guard_update on private.file_mutation_approval_grants;
create trigger file_mutation_grant_guard_update
before update on private.file_mutation_approval_grants
for each row execute function private.guard_file_mutation_grant_update();

revoke all on function private.guard_file_mutation_grant_insert() from public, anon, authenticated, service_role;
revoke all on function private.guard_file_mutation_grant_update() from public, anon, authenticated, service_role;

create unique index if not exists file_grants_one_grant_per_request_idx
  on private.file_mutation_approval_grants (request_id);

create index if not exists file_grants_scope_request_idx
  on private.file_mutation_approval_grants (organization_id, workspace_id, request_id);
create index if not exists file_grants_scope_status_expiry_idx
  on private.file_mutation_approval_grants (organization_id, workspace_id, status, expires_at);



alter table private.file_mutation_approval_grants enable row level security;
alter table private.file_mutation_approval_events enable row level security;
revoke all on table private.file_mutation_approval_grants,
  private.file_mutation_approval_events from public, anon, authenticated, service_role;


create or replace function public.consume_file_mutation_approval_grant(
  p_grant_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_request_id text,
  p_task_id text,
  p_mission_id text,
  p_target_entity_id text,
  p_operation text,
  p_source_path text,
  p_destination_path text,
  p_input_digest text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
  v_executor_user_id uuid;
  v_approver_user_id uuid;
  v_request private.execution_requests%rowtype;
  v_organization private.organizations%rowtype;
  v_workspace private.workspaces%rowtype;
  v_executor_org private.organization_memberships%rowtype;
  v_approver_org private.organization_memberships%rowtype;
  v_executor_workspace private.workspace_memberships%rowtype;
  v_approver_workspace private.workspace_memberships%rowtype;
  v_workspace_member private.workspace_memberships%rowtype;
  v_grant private.file_mutation_approval_grants%rowtype;
  v_member private.organization_memberships%rowtype;
  v_now timestamptz;
begin
  -- The authenticated JWT subject is the only source of executor identity.
  v_executor_user_id := auth.uid();
  if v_executor_user_id is null then
    return false;
  end if;

  if p_grant_id is null or p_organization_id is null or p_workspace_id is null
     or p_request_id is null or p_task_id is null or p_mission_id is null
     or p_target_entity_id is null or p_operation is null or p_source_path is null
     or p_input_digest is null
     or p_operation not in ('CREATE','MODIFY','COPY','MOVE','RENAME','DELETE')
     or p_input_digest !~ '^[0-9a-f]{64}$' then
    return false;
  end if;

  -- Non-locking hint read only to discover the approver ID for deterministic
  -- membership lock ordering. The locked grant is re-read and fully checked.
  select g.approver_user_id
    into v_approver_user_id
    from private.file_mutation_approval_grants g
   where g.grant_id = p_grant_id
     and g.organization_id = p_organization_id
     and g.workspace_id = p_workspace_id;
  if not found or v_approver_user_id is null
     or v_approver_user_id = v_executor_user_id then
    return false;
  end if;

  -- Global lock order: organization -> workspace -> execution request ->
  -- organization memberships ordered by user UUID -> workspace memberships
  -- ordered by user UUID -> grant. Membership revocation/demotion updates the
  -- same locked row. Approver authority is organization-role based, but the
  -- approver must also remain an active member of this exact workspace.
  select o.* into v_organization
    from private.organizations o
   where o.organization_id = p_organization_id
   for update;
  if not found or v_organization.status <> 'ACTIVE' then return false; end if;

  select w.* into v_workspace
    from private.workspaces w
   where w.organization_id = p_organization_id
     and w.workspace_id = p_workspace_id
   for update;
  if not found or v_workspace.status <> 'ACTIVE' then return false; end if;

  select r.* into v_request
    from private.execution_requests r
   where r.request_id = p_request_id
   for update;
  if not found
     or v_request.status <> 'READY'
     or v_request.organization_id is distinct from p_organization_id
     or v_request.workspace_id is distinct from p_workspace_id
     or v_request.task_id is distinct from p_task_id
     or v_request.mission_id is distinct from p_mission_id
     or v_request.executor_user_id is distinct from v_executor_user_id
     or v_request.input_digest is distinct from p_input_digest then
    return false;
  end if;

  for v_member in
    select m.*
      from private.organization_memberships m
     where m.organization_id = p_organization_id
       and m.user_id in (v_executor_user_id, v_approver_user_id)
     order by m.user_id
     for update
  loop
    if v_member.user_id = v_executor_user_id then
      v_executor_org := v_member;
    end if;
    if v_member.user_id = v_approver_user_id then
      v_approver_org := v_member;
    end if;
  end loop;

  if v_executor_org.user_id is null
     or v_executor_org.status <> 'ACTIVE'
     or v_approver_org.user_id is null
     or v_approver_org.status <> 'ACTIVE' then
    return false;
  end if;

  -- Explicit role policy: FOUNDER is required for FOUNDER grants; ADMIN grants
  -- accept only the explicit FOUNDER/ADMIN allowlist. No lexical hierarchy.
  for v_workspace_member in
    select wm.*
      from private.workspace_memberships wm
     where wm.organization_id = p_organization_id
       and wm.workspace_id = p_workspace_id
       and wm.user_id in (v_executor_user_id, v_approver_user_id)
     order by wm.user_id
     for update
  loop
    if v_workspace_member.user_id = v_executor_user_id then
      v_executor_workspace := v_workspace_member;
    end if;
    if v_workspace_member.user_id = v_approver_user_id then
      v_approver_workspace := v_workspace_member;
    end if;
  end loop;

  if v_executor_workspace.user_id is null
     or v_executor_workspace.status <> 'ACTIVE'
     or v_approver_workspace.user_id is null
     or v_approver_workspace.status <> 'ACTIVE' then
    return false;
  end if;

  select g.* into v_grant
    from private.file_mutation_approval_grants g
   where g.grant_id = p_grant_id
   for update;
  v_now := clock_timestamp();
  if not found
     or v_grant.status <> 'APPROVED'
     or v_grant.consumed_at is not null
     or v_grant.decided_at is null
     or v_grant.expires_at <= v_now
     or v_grant.organization_id is distinct from p_organization_id
     or v_grant.workspace_id is distinct from p_workspace_id
     or v_grant.request_id is distinct from p_request_id
     or v_grant.task_id is distinct from p_task_id
     or v_grant.mission_id is distinct from p_mission_id
     or v_grant.requester_user_id is distinct from v_request.requester_user_id
     or v_grant.executor_user_id is distinct from v_executor_user_id
     or v_grant.approver_user_id is distinct from v_approver_user_id
     or v_grant.target_entity_type is distinct from 'FILE'
     or v_grant.target_entity_id is distinct from p_target_entity_id
     or v_grant.operation is distinct from p_operation
     or v_grant.source_path is distinct from p_source_path
     or v_grant.destination_path is distinct from p_destination_path
     or v_grant.input_digest is distinct from p_input_digest
     or (v_grant.required_role = 'FOUNDER' and v_approver_org.role <> 'FOUNDER')
     or (v_grant.required_role = 'ADMIN' and v_approver_org.role not in ('FOUNDER','ADMIN')) then
    return false;
  end if;

  update private.file_mutation_approval_grants
     set status = 'CONSUMED',
         consumed_at = v_now
   where grant_id = p_grant_id
     and status = 'APPROVED'
     and consumed_at is null
     and expires_at > v_now;
  if not found then return false; end if;

  insert into private.file_mutation_approval_events
    (grant_id, actor_user_id, event_type, occurred_at)
  values
    (p_grant_id, v_executor_user_id, 'CONSUMED', v_now);

  return true;
end;
$function$;

-- The SECURITY DEFINER owner is a dedicated NOLOGIN role with only the
-- column privileges required for row-locking and the single grant transition.
do $role$
begin
  create role happy_file_grant_consume_rpc_owner nologin nobypassrls;
exception when duplicate_object then null;
end
$role$;

drop policy if exists happy_file_grant_consume_org_select on private.file_mutation_approval_grants;
drop policy if exists happy_file_grant_consume_org_lock on private.file_mutation_approval_grants;
drop policy if exists happy_file_grant_consume_workspace_select on private.workspaces;
drop policy if exists happy_file_grant_consume_workspace_lock on private.workspaces;
drop policy if exists happy_file_grant_consume_org_member_select on private.organization_memberships;
drop policy if exists happy_file_grant_consume_org_member_lock on private.organization_memberships;
drop policy if exists happy_file_grant_consume_workspace_member_select on private.workspace_memberships;
drop policy if exists happy_file_grant_consume_workspace_member_lock on private.workspace_memberships;
drop policy if exists happy_file_grant_consume_request_select on private.execution_requests;
drop policy if exists happy_file_grant_consume_request_lock on private.execution_requests;
drop policy if exists happy_file_grant_consume_grant_select on private.file_mutation_approval_grants;
drop policy if exists happy_file_grant_consume_grant_update on private.file_mutation_approval_grants;
drop policy if exists happy_file_grant_consume_event_insert on private.file_mutation_approval_grants;
create policy happy_file_grant_consume_org_select
  on private.organizations for select to happy_file_grant_consume_rpc_owner using (true);
create policy happy_file_grant_consume_org_lock
  on private.organizations for update to happy_file_grant_consume_rpc_owner using (true) with check (false);
create policy happy_file_grant_consume_workspace_select
  on private.workspaces for select to happy_file_grant_consume_rpc_owner using (true);
create policy happy_file_grant_consume_workspace_lock
  on private.workspaces for update to happy_file_grant_consume_rpc_owner using (true) with check (false);
create policy happy_file_grant_consume_org_member_select
  on private.organization_memberships for select to happy_file_grant_consume_rpc_owner using (true);
create policy happy_file_grant_consume_org_member_lock
  on private.organization_memberships for update to happy_file_grant_consume_rpc_owner using (true) with check (false);
create policy happy_file_grant_consume_workspace_member_select
  on private.workspace_memberships for select to happy_file_grant_consume_rpc_owner using (true);
create policy happy_file_grant_consume_workspace_member_lock
  on private.workspace_memberships for update to happy_file_grant_consume_rpc_owner using (true) with check (false);
create policy happy_file_grant_consume_request_select
  on private.execution_requests for select to happy_file_grant_consume_rpc_owner using (true);
create policy happy_file_grant_consume_request_lock
  on private.execution_requests for update to happy_file_grant_consume_rpc_owner using (true) with check (false);
create policy happy_file_grant_consume_grant_select
  on private.file_mutation_approval_grants for select to happy_file_grant_consume_rpc_owner using (true);
create policy happy_file_grant_consume_grant_update
  on private.file_mutation_approval_grants for update to happy_file_grant_consume_rpc_owner
  using (status = 'APPROVED' and consumed_at is null and executor_user_id = auth.uid())
  with check (status = 'CONSUMED' and consumed_at is not null and executor_user_id = auth.uid());
create policy happy_file_grant_consume_event_insert
  on private.file_mutation_approval_events for insert to happy_file_grant_consume_rpc_owner
  with check (
    event_type = 'CONSUMED'
    and actor_user_id = auth.uid()
    and exists (
      select 1 from private.file_mutation_approval_grants g
       where g.grant_id = file_mutation_approval_events.grant_id
         and g.status = 'CONSUMED'
         and g.executor_user_id = auth.uid()
    )
  );

grant usage on schema private, auth to happy_file_grant_consume_rpc_owner;
grant execute on function auth.uid() to happy_file_grant_consume_rpc_owner;
grant execute on function private.guard_file_mutation_grant_insert()
  to happy_file_grant_consume_rpc_owner;
grant execute on function private.guard_file_mutation_grant_update()
  to happy_file_grant_consume_rpc_owner;
grant select on private.organizations, private.workspaces,
  private.organization_memberships, private.workspace_memberships,
  private.execution_requests, private.file_mutation_approval_grants
  to happy_file_grant_consume_rpc_owner;
grant update (created_at) on private.organizations, private.workspaces,
  private.organization_memberships, private.workspace_memberships,
  private.execution_requests
  to happy_file_grant_consume_rpc_owner;
grant update (status, consumed_at) on private.file_mutation_approval_grants
  to happy_file_grant_consume_rpc_owner;
grant insert on private.file_mutation_approval_events
  to happy_file_grant_consume_rpc_owner;

grant usage, create on schema public to happy_file_grant_consume_rpc_owner;
alter function public.consume_file_mutation_approval_grant(
  uuid,uuid,uuid,text,text,text,text,text,text,text,text
) owner to happy_file_grant_consume_rpc_owner;
revoke create on schema public from happy_file_grant_consume_rpc_owner;

revoke all on function public.consume_file_mutation_approval_grant(
  uuid,uuid,uuid,text,text,text,text,text,text,text,text
) from public, anon, service_role;
grant execute on function public.consume_file_mutation_approval_grant(
  uuid,uuid,uuid,text,text,text,text,text,text,text,text
) to authenticated;

do $privileges$
begin
  if not exists (
    select 1 from pg_roles
     where rolname = 'happy_file_grant_consume_rpc_owner'
       and rolcanlogin = false
       and rolbypassrls = false
  ) then
    raise exception 'FILE consume RPC owner must be NOLOGIN NOBYPASSRLS';
  end if;
  if not has_function_privilege('happy_file_grant_consume_rpc_owner',
      'auth.uid()', 'EXECUTE')
     or not has_table_privilege('happy_file_grant_consume_rpc_owner',
      'private.file_mutation_approval_grants', 'SELECT')
     or not has_table_privilege('happy_file_grant_consume_rpc_owner',
      'private.file_mutation_approval_events', 'INSERT')
     or not has_column_privilege('happy_file_grant_consume_rpc_owner',
      'private.file_mutation_approval_grants', 'status', 'UPDATE')
     or not has_column_privilege('happy_file_grant_consume_rpc_owner',
      'private.file_mutation_approval_grants', 'consumed_at', 'UPDATE')
     or not has_column_privilege('happy_file_grant_consume_rpc_owner',
      'private.organizations', 'created_at', 'UPDATE')
     or not has_column_privilege('happy_file_grant_consume_rpc_owner',
      'private.workspaces', 'created_at', 'UPDATE')
     or not has_column_privilege('happy_file_grant_consume_rpc_owner',
      'private.organization_memberships', 'created_at', 'UPDATE')
     or not has_column_privilege('happy_file_grant_consume_rpc_owner',
      'private.workspace_memberships', 'created_at', 'UPDATE')
     or not has_column_privilege('happy_file_grant_consume_rpc_owner',
      'private.execution_requests', 'created_at', 'UPDATE') then
    raise exception 'FILE consume RPC owner lacks its narrow required privileges';
  end if;
  if has_table_privilege('happy_file_grant_consume_rpc_owner',
      'private.file_mutation_approval_events', 'UPDATE,DELETE')
     or has_table_privilege('happy_file_grant_consume_rpc_owner',
      'private.file_mutation_approval_grants', 'DELETE')
     or has_table_privilege('happy_file_grant_consume_rpc_owner',
      'private.execution_requests', 'INSERT,DELETE')
     or has_table_privilege('happy_file_grant_consume_rpc_owner',
      'private.file_mutation_approval_grants', 'INSERT')
     or has_column_privilege('happy_file_grant_consume_rpc_owner',
      'private.organization_memberships', 'status', 'UPDATE')
     or has_column_privilege('happy_file_grant_consume_rpc_owner',
      'private.workspace_memberships', 'status', 'UPDATE')
     or has_column_privilege('happy_file_grant_consume_rpc_owner',
      'private.execution_requests', 'status', 'UPDATE') then
    raise exception 'FILE consume RPC owner has unexpected mutation privileges';
  end if;
  if has_function_privilege('anon',
      'public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)', 'EXECUTE')
     or has_function_privilege('service_role',
      'public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)', 'EXECUTE')
     or not has_function_privilege('authenticated',
      'public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text)', 'EXECUTE') then
    raise exception 'FILE consume RPC execute grants are not least-privilege';
  end if;
end
$privileges$;



-- DESIGN-ONLY candidate. Do not apply to a connected/shared Supabase project.
-- Requires private.file_mutation_approval_grants and its referenced tenant/request
-- tables from 20261119_file_mutation_atomic_consume_candidate.sql.
-- Grant discovery is executor-bound: auth.uid() is the only executor authority.
-- Consumption remains a separate atomic transaction RPC.

create or replace function public.resolve_authenticated_file_mutation_approval_grant(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_request_id text,
  p_task_id text,
  p_mission_id text,
  p_requester_user_id uuid,
  p_target_entity_id text,
  p_operation text,
  p_source_path text,
  p_destination_path text,
  p_input_digest text
)
returns table (
  grant_id uuid,
  request_id text,
  task_id text,
  mission_id text,
  requester_user_id uuid,
  executor_user_id uuid,
  approver_user_id uuid,
  organization_id uuid,
  workspace_id uuid,
  target_entity_type text,
  target_entity_id text,
  operation text,
  source_path text,
  destination_path text,
  input_digest text,
  required_role text,
  status text,
  expires_at timestamptz,
  consumed_at timestamptz
)
language sql
security definer
set search_path = pg_catalog
as $function$
  select
    g.grant_id,
    g.request_id,
    g.task_id,
    g.mission_id,
    g.requester_user_id,
    g.executor_user_id,
    g.approver_user_id,
    g.organization_id,
    g.workspace_id,
    g.target_entity_type,
    g.target_entity_id,
    g.operation,
    g.source_path,
    g.destination_path,
    g.input_digest,
    g.required_role,
    g.status,
    g.expires_at,
    g.consumed_at
  from private.file_mutation_approval_grants g
  join private.execution_requests r
    on r.request_id = g.request_id
   and r.task_id = g.task_id
   and r.mission_id = g.mission_id
   and r.requester_user_id = g.requester_user_id
   and r.executor_user_id = g.executor_user_id
   and r.organization_id = g.organization_id
   and r.workspace_id = g.workspace_id
  join private.organizations o
    on o.organization_id = g.organization_id
   and o.status = 'ACTIVE'
  join private.workspaces w
    on w.organization_id = g.organization_id
   and w.workspace_id = g.workspace_id
   and w.status = 'ACTIVE'
  join private.organization_memberships executor_om
    on executor_om.organization_id = g.organization_id
   and executor_om.user_id = auth.uid()
   and executor_om.status = 'ACTIVE'
  join private.workspace_memberships executor_wm
    on executor_wm.organization_id = g.organization_id
   and executor_wm.workspace_id = g.workspace_id
   and executor_wm.user_id = auth.uid()
   and executor_wm.status = 'ACTIVE'
  where auth.uid() is not null
    and g.executor_user_id = auth.uid()
    and r.executor_user_id = auth.uid()
    and r.input_digest = g.input_digest
    and r.status = 'READY'
    and g.organization_id = p_organization_id
    and g.workspace_id = p_workspace_id
    and g.request_id = p_request_id
    and g.task_id = p_task_id
    and g.mission_id = p_mission_id
    and g.requester_user_id = p_requester_user_id
    and g.target_entity_type = 'FILE'
    and g.target_entity_id = p_target_entity_id
    and g.operation = p_operation
    and g.source_path = p_source_path
    and g.destination_path is not distinct from p_destination_path
    and g.input_digest = p_input_digest
    and g.status = 'APPROVED'
    and g.decided_at is not null
    and g.consumed_at is null
    and g.expires_at > clock_timestamp()
    and p_operation in ('CREATE','MODIFY','COPY','MOVE','RENAME','DELETE')
    and p_input_digest ~ '^[0-9a-f]{64}$';
$function$;

-- Dedicated non-login read-only function owner. Never use service_role.
do $role$
begin
  create role happy_file_grant_lookup_rpc_owner nologin nobypassrls;
exception when duplicate_object then null;
end
$role$;
drop policy if exists happy_file_grant_lookup_grant_select on private.file_mutation_approval_grants;
drop policy if exists happy_file_grant_lookup_request_select on private.file_mutation_approval_grants;
drop policy if exists happy_file_grant_lookup_org_select on private.file_mutation_approval_grants;
drop policy if exists happy_file_grant_lookup_workspace_select on private.file_mutation_approval_grants;
drop policy if exists happy_file_grant_lookup_org_member_select on private.file_mutation_approval_grants;
drop policy if exists happy_file_grant_lookup_workspace_member_select on private.file_mutation_approval_grants;
create policy happy_file_grant_lookup_grant_select
  on private.file_mutation_approval_grants for select to happy_file_grant_lookup_rpc_owner using (true);
create policy happy_file_grant_lookup_request_select
  on private.execution_requests for select to happy_file_grant_lookup_rpc_owner using (true);
create policy happy_file_grant_lookup_org_select
  on private.organizations for select to happy_file_grant_lookup_rpc_owner using (true);
create policy happy_file_grant_lookup_workspace_select
  on private.workspaces for select to happy_file_grant_lookup_rpc_owner using (true);
create policy happy_file_grant_lookup_org_member_select
  on private.organization_memberships for select to happy_file_grant_lookup_rpc_owner using (true);
create policy happy_file_grant_lookup_workspace_member_select
  on private.workspace_memberships for select to happy_file_grant_lookup_rpc_owner using (true);


grant usage on schema private, auth to happy_file_grant_lookup_rpc_owner;
grant select on private.file_mutation_approval_grants,
  private.execution_requests, private.organizations, private.workspaces,
  private.organization_memberships, private.workspace_memberships
  to happy_file_grant_lookup_rpc_owner;
grant execute on function auth.uid() to happy_file_grant_lookup_rpc_owner;
grant usage, create on schema public to happy_file_grant_lookup_rpc_owner;

alter function public.resolve_authenticated_file_mutation_approval_grant(
  uuid,uuid,text,text,text,uuid,text,text,text,text,text
) owner to happy_file_grant_lookup_rpc_owner;

revoke all on function public.resolve_authenticated_file_mutation_approval_grant(
  uuid,uuid,text,text,text,uuid,text,text,text,text,text
) from public, anon, service_role;
grant execute on function public.resolve_authenticated_file_mutation_approval_grant(
  uuid,uuid,text,text,text,uuid,text,text,text,text,text
) to authenticated;

do $privileges$
begin
  if not exists (
    select 1 from pg_roles
     where rolname = 'happy_file_grant_lookup_rpc_owner'
       and rolcanlogin = false
       and rolbypassrls = false
  ) then
    raise exception 'file grant lookup RPC owner must be NOLOGIN NOBYPASSRLS';
  end if;
  if not has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.file_mutation_approval_grants', 'SELECT')
     or not has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.execution_requests', 'SELECT')
     or not has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.organizations', 'SELECT')
     or not has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.workspaces', 'SELECT') then
    raise exception 'file grant lookup RPC owner lacks required SELECT privileges';
  end if;
  if has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.file_mutation_approval_grants', 'INSERT,UPDATE,DELETE')
     or has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.execution_requests', 'INSERT,UPDATE,DELETE')
     or has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.organizations', 'INSERT,UPDATE,DELETE')
     or has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.workspaces', 'INSERT,UPDATE,DELETE') then
    raise exception 'file grant lookup RPC owner unexpectedly has write privileges';
  end if;
  if not has_function_privilege('authenticated',
      'public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text)', 'EXECUTE')
     or has_function_privilege('anon',
      'public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text)', 'EXECUTE')
     or has_function_privilege('service_role',
      'public.resolve_authenticated_file_mutation_approval_grant(uuid,uuid,text,text,text,uuid,text,text,text,text,text)', 'EXECUTE') then
    raise exception 'file grant lookup RPC grants are not least-privilege';
  end if;
end
$privileges$;


-- Resolve the persisted approver's current membership while still executing
-- under the named executor's JWT. The caller cannot nominate another user.
create or replace function public.resolve_authenticated_file_mutation_approver_membership(
  p_grant_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid
)
returns table (
  approver_user_id uuid,
  organization_id uuid,
  workspace_id uuid,
  organization_role text,
  workspace_role text
)
language sql
security definer
set search_path = pg_catalog
as $function$
  select
    g.approver_user_id,
    g.organization_id,
    g.workspace_id,
    om.role,
    wm.role
  from private.file_mutation_approval_grants g
  join private.execution_requests r
    on r.request_id = g.request_id
   and r.task_id = g.task_id
   and r.mission_id = g.mission_id
   and r.requester_user_id = g.requester_user_id
   and r.executor_user_id = g.executor_user_id
   and r.organization_id = g.organization_id
   and r.workspace_id = g.workspace_id
  join private.organizations o
    on o.organization_id = g.organization_id
   and o.status = 'ACTIVE'
  join private.workspaces w
    on w.organization_id = g.organization_id
   and w.workspace_id = g.workspace_id
   and w.status = 'ACTIVE'
  join private.organization_memberships om
    on om.organization_id = g.organization_id
   and om.user_id = g.approver_user_id
   and om.status = 'ACTIVE'
  join private.workspace_memberships wm
    on wm.organization_id = g.organization_id
   and wm.workspace_id = g.workspace_id
   and wm.user_id = g.approver_user_id
   and wm.status = 'ACTIVE'
  where auth.uid() is not null
    and g.executor_user_id = auth.uid()
    and r.executor_user_id = auth.uid()
    and r.input_digest = g.input_digest
    and r.status = 'READY'
    and g.grant_id = p_grant_id
    and g.organization_id = p_organization_id
    and g.workspace_id = p_workspace_id
    and g.approver_user_id <> g.requester_user_id
    and g.approver_user_id <> g.executor_user_id
    and g.target_entity_type = 'FILE'
    and g.status = 'APPROVED'
    and g.decided_at is not null
    and g.consumed_at is null
    and g.expires_at > clock_timestamp()
    and (
      (g.required_role = 'FOUNDER' and om.role = 'FOUNDER')
      or (g.required_role = 'ADMIN' and om.role in ('FOUNDER','ADMIN'))
    )
    and length(btrim(om.role)) > 0
    and length(btrim(wm.role)) > 0;
$function$;

alter function public.resolve_authenticated_file_mutation_approver_membership(
  uuid,uuid,uuid
) owner to happy_file_grant_lookup_rpc_owner;
revoke create on schema public from happy_file_grant_lookup_rpc_owner;

revoke all on function public.resolve_authenticated_file_mutation_approver_membership(
  uuid,uuid,uuid
) from public, anon, service_role;
grant execute on function public.resolve_authenticated_file_mutation_approver_membership(
  uuid,uuid,uuid
) to authenticated;

do $approver_privileges$
begin
  if not has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.organization_memberships', 'SELECT')
     or not has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.workspace_memberships', 'SELECT') then
    raise exception 'approver lookup RPC owner lacks membership SELECT privileges';
  end if;
  if has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.organization_memberships', 'INSERT,UPDATE,DELETE')
     or has_table_privilege('happy_file_grant_lookup_rpc_owner',
      'private.workspace_memberships', 'INSERT,UPDATE,DELETE') then
    raise exception 'approver lookup RPC owner unexpectedly has membership write privileges';
  end if;
  if not has_function_privilege('authenticated',
      'public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid)', 'EXECUTE')
     or has_function_privilege('anon',
      'public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid)', 'EXECUTE')
     or has_function_privilege('service_role',
      'public.resolve_authenticated_file_mutation_approver_membership(uuid,uuid,uuid)', 'EXECUTE') then
    raise exception 'approver lookup RPC grants are not least-privilege';
  end if;
end
$approver_privileges$;

create or replace function public.decide_authenticated_execution_request(
  p_request_id text,
  p_decision text,
  p_reason text
)
returns boolean
language plpgsql security definer set search_path = pg_catalog
as $decision$
declare
  v_approver uuid := auth.uid();
  v_request private.execution_requests%rowtype;
  v_org private.organizations%rowtype;
  v_workspace private.workspaces%rowtype;
  v_member private.organization_memberships%rowtype;
  v_workspace_member private.workspace_memberships%rowtype;
  v_approver_org_role text;
  v_approver_workspace_role text;
  v_decided_at timestamptz;
  v_requester_org_active boolean := false;
  v_approver_org_active boolean := false;
  v_requester_workspace_active boolean := false;
  v_approver_workspace_active boolean := false;
  v_file_operation text;
  v_file_source_path text;
  v_file_destination_path text;
  v_file_target_entity_id text;
  v_file_grant_id uuid;
begin
  if v_approver is null or p_request_id is null or length(btrim(p_request_id)) = 0
     or p_decision is null or p_decision not in ('APPROVED','REJECTED')
     or p_reason is null or length(btrim(p_reason)) = 0 or length(p_reason) > 1000 then
    return false;
  end if;

  select o.* into v_org
    from private.organizations o
    join private.execution_requests r on r.organization_id = o.organization_id
   where r.request_id = p_request_id
   for update of o;
  if not found or v_org.status <> 'ACTIVE' then return false; end if;

  select w.* into v_workspace
    from private.workspaces w
    join private.execution_requests r
      on r.organization_id = w.organization_id and r.workspace_id = w.workspace_id
   where r.request_id = p_request_id
   for update of w;
  if not found or v_workspace.status <> 'ACTIVE' then return false; end if;

  select r.* into v_request
    from private.execution_requests r
   where r.request_id = p_request_id
   for update;
  if not found or v_request.status <> 'WAITING_APPROVAL'
     or v_request.approval_status <> 'PENDING'
     or v_request.required_approval_role <> 'FOUNDER'
     or v_request.requires_approval is distinct from true
     or v_request.requester_user_id = v_approver then
    return false;
  end if;

  for v_member in
    select om.* from private.organization_memberships om
     where om.organization_id = v_request.organization_id
       and om.user_id in (v_request.requester_user_id, v_approver)
     order by om.user_id
     for update
  loop
    if v_member.user_id = v_request.requester_user_id then
      v_requester_org_active := v_member.status = 'ACTIVE';
    elsif v_member.user_id = v_approver then
      v_approver_org_active := v_member.status = 'ACTIVE';
      v_approver_org_role := v_member.role;
    end if;
  end loop;

  if not v_requester_org_active or not v_approver_org_active
     or v_approver_org_role <> 'FOUNDER' then
    return false;
  end if;

  for v_workspace_member in
    select wm.* from private.workspace_memberships wm
     where wm.organization_id = v_request.organization_id
       and wm.workspace_id = v_request.workspace_id
       and wm.user_id in (v_request.requester_user_id, v_approver)
     order by wm.user_id
     for update
  loop
    if v_workspace_member.user_id = v_request.requester_user_id then
      v_requester_workspace_active := v_workspace_member.status = 'ACTIVE';
    elsif v_workspace_member.user_id = v_approver then
      v_approver_workspace_active := v_workspace_member.status = 'ACTIVE';
      v_approver_workspace_role := v_workspace_member.role;
    end if;
  end loop;

  if not v_requester_workspace_active or not v_approver_workspace_active
     or v_approver_workspace_role not in ('FOUNDER','ADMIN','OWNER') then
    return false;
  end if;

  -- A FILE mutation approval must atomically mint the exact one-time
  -- mutation grant. Its digest is the immutable PostgreSQL digest of the
  -- entire persisted execution-request input, not a caller-supplied hash.
  if p_decision = 'APPROVED'
     and v_request.capability = 'FILE'
     and v_request.action in ('CREATE','MODIFY','COPY','MOVE','RENAME','DELETE') then
    v_file_operation := upper(coalesce(
      nullif(v_request.input ->> 'operation', ''),
      nullif(v_request.input ->> 'action', '')
    ));
    v_file_source_path := v_request.input ->> 'path';
    v_file_destination_path := nullif(v_request.input ->> 'destinationPath', '');
    v_file_target_entity_id := v_request.target_reference ->> 'entityId';

    if v_file_operation is distinct from v_request.action
       or v_file_operation not in ('CREATE','MODIFY','COPY','MOVE','RENAME','DELETE')
       or v_request.target_reference ->> 'entityType' is distinct from 'FILE'
       or v_file_target_entity_id is null
       or length(btrim(v_file_target_entity_id)) = 0
       or v_file_source_path is null
       or length(btrim(v_file_source_path)) = 0
       or left(v_file_source_path, 1) = '/'
       or position(chr(92) in v_file_source_path) > 0
       or v_file_source_path ~ '(^|/)\.\.(/|$)'
       or v_file_source_path ~ '^[A-Za-z]:'
       or v_file_source_path ~ '[[:cntrl:]]'
       or (v_file_destination_path is not null and (
         length(btrim(v_file_destination_path)) = 0
         or left(v_file_destination_path, 1) = '/'
         or position(chr(92) in v_file_destination_path) > 0
         or v_file_destination_path ~ '(^|/)\.\.(/|$)'
         or v_file_destination_path ~ '^[A-Za-z]:'
         or v_file_destination_path ~ '[[:cntrl:]]'
       ))
       or (v_file_operation in ('COPY','MOVE','RENAME') and v_file_destination_path is null)
       or v_request.input_digest is null
       or v_request.input_digest !~ '^[0-9a-f]{64}$'
       or v_request.required_approval_role is null
       or v_request.required_approval_role not in ('FOUNDER','ADMIN') then
      return false;
    end if;
  end if;

  v_decided_at := clock_timestamp();
  update private.execution_requests
     set approval_status = p_decision,
         decided_at = v_decided_at,
         decided_by = v_approver,
         decision_reason = btrim(p_reason),
         status = case when p_decision = 'APPROVED' then 'READY' else 'CANCELLED' end
   where request_id = p_request_id
     and approval_status = 'PENDING'
     and status = 'WAITING_APPROVAL';
  if not found then return false; end if;

  insert into private.execution_request_approval_events(
    request_id,actor_user_id,decision,reason,occurred_at
  ) values (p_request_id,v_approver,p_decision,btrim(p_reason),v_decided_at);

  if p_decision = 'APPROVED'
     and v_request.capability = 'FILE'
     and v_file_operation is not null then
    insert into private.file_mutation_approval_grants (
      grant_id, request_id, task_id, mission_id,
      requester_user_id, executor_user_id, approver_user_id,
      organization_id, workspace_id, target_entity_type, target_entity_id,
      operation, source_path, destination_path, input_digest,
      required_role, status, expires_at
    ) values (
      gen_random_uuid(), v_request.request_id, v_request.task_id, v_request.mission_id,
      v_request.requester_user_id, v_request.executor_user_id, v_approver,
      v_request.organization_id, v_request.workspace_id, 'FILE', v_file_target_entity_id,
      v_file_operation, v_file_source_path, v_file_destination_path, v_request.input_digest,
      v_request.required_approval_role, 'PENDING', v_decided_at + interval '15 minutes'
    ) returning grant_id into v_file_grant_id;

    update private.file_mutation_approval_grants
       set status = 'APPROVED',
           decided_at = v_decided_at
     where grant_id = v_file_grant_id
       and status = 'PENDING';
    if not found then
      raise exception 'FILE mutation grant approval transition failed';
    end if;
  end if;
  return true;
end;
$decision$;


drop policy if exists happy_execution_decision_file_grant_select on private.file_mutation_approval_grants;
drop policy if exists happy_execution_decision_file_grant_insert on private.file_mutation_approval_grants;
drop policy if exists happy_execution_decision_file_grant_update on private.file_mutation_approval_grants;
create policy happy_execution_decision_file_grant_select
  on private.file_mutation_approval_grants for select to happy_execution_request_decision_rpc_owner using (true);
create policy happy_execution_decision_file_grant_insert
  on private.file_mutation_approval_grants for insert to happy_execution_request_decision_rpc_owner
  with check (
    status = 'PENDING'
    and decided_at is null
    and consumed_at is null
    and approver_user_id = auth.uid()
    and requester_user_id <> approver_user_id
  );
create policy happy_execution_decision_file_grant_update
  on private.file_mutation_approval_grants for update to happy_execution_request_decision_rpc_owner
  using (status = 'PENDING' and approver_user_id = auth.uid())
  with check (
    status = 'APPROVED'
    and decided_at is not null
    and consumed_at is null
    and approver_user_id = auth.uid()
  );

grant usage on schema private,auth to happy_execution_request_decision_rpc_owner;
grant select on private.execution_requests,
  private.organizations,private.workspaces,
  private.organization_memberships,private.workspace_memberships
  to happy_execution_request_decision_rpc_owner;
grant update (approval_status,decided_at,decided_by,decision_reason,status)
  on private.execution_requests to happy_execution_request_decision_rpc_owner;
grant update (created_at) on private.organizations,private.workspaces,
  private.organization_memberships,private.workspace_memberships
  to happy_execution_request_decision_rpc_owner;
grant insert on private.execution_request_approval_events
  to happy_execution_request_decision_rpc_owner;
grant select,insert on private.file_mutation_approval_grants
  to happy_execution_request_decision_rpc_owner;
grant update (status, decided_at) on private.file_mutation_approval_grants
  to happy_execution_request_decision_rpc_owner;
grant execute on function private.guard_file_mutation_grant_insert()
  to happy_execution_request_decision_rpc_owner;
grant execute on function private.guard_file_mutation_grant_update()
  to happy_execution_request_decision_rpc_owner;
grant execute on function auth.uid() to happy_execution_request_decision_rpc_owner;
grant usage, create on schema public to happy_execution_request_decision_rpc_owner;
alter function public.decide_authenticated_execution_request(text,text,text)
  owner to happy_execution_request_decision_rpc_owner;
revoke create on schema public from happy_execution_request_decision_rpc_owner;
revoke all on function public.decide_authenticated_execution_request(text,text,text)
  from public,anon,service_role;
grant execute on function public.decide_authenticated_execution_request(text,text,text)
  to authenticated;





-- Existing founder decision owner is NOLOGIN/NOBYPASSRLS. It can only
-- insert a pending grant and perform the single PENDING -> APPROVED transition.
revoke update (status) on private.organizations from happy_execution_request_decision_rpc_owner;
revoke update (status) on private.workspaces from happy_execution_request_decision_rpc_owner;
revoke update (status) on private.organization_memberships from happy_execution_request_decision_rpc_owner;
revoke update (status) on private.workspace_memberships from happy_execution_request_decision_rpc_owner;
grant update (created_at) on private.organizations, private.workspaces,
  private.organization_memberships, private.workspace_memberships
  to happy_execution_request_decision_rpc_owner;
grant select, insert on private.file_mutation_approval_grants
  to happy_execution_request_decision_rpc_owner;
grant update (status, decided_at) on private.file_mutation_approval_grants
  to happy_execution_request_decision_rpc_owner;
grant execute on function private.guard_file_mutation_grant_insert()
  to happy_execution_request_decision_rpc_owner;
grant execute on function private.guard_file_mutation_grant_update()
  to happy_execution_request_decision_rpc_owner;
revoke all on function public.decide_authenticated_execution_request(text,text,text)
  from public, anon, service_role;
grant execute on function public.decide_authenticated_execution_request(text,text,text)
  to authenticated;

do $decision_privileges$
begin
  if not exists (
    select 1 from pg_roles
     where rolname = 'happy_execution_request_decision_rpc_owner'
       and rolcanlogin = false
       and rolbypassrls = false
  ) then
    raise exception 'execution decision RPC owner must be NOLOGIN NOBYPASSRLS';
  end if;
  if not has_function_privilege('happy_execution_request_decision_rpc_owner',
      'auth.uid()', 'EXECUTE')
     or not has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.execution_requests', 'status', 'UPDATE')
     or not has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.execution_requests', 'approval_status', 'UPDATE')
     or not has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.file_mutation_approval_grants', 'status', 'UPDATE')
     or not has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.file_mutation_approval_grants', 'decided_at', 'UPDATE')
     or not has_table_privilege('happy_execution_request_decision_rpc_owner',
      'private.file_mutation_approval_grants', 'INSERT')
     or not has_table_privilege('happy_execution_request_decision_rpc_owner',
      'private.execution_request_approval_events', 'INSERT') then
    raise exception 'execution decision RPC owner lacks required approval privileges';
  end if;
  if has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.execution_requests', 'input', 'UPDATE')
     or has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.execution_requests', 'input_digest', 'UPDATE')
     or has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.execution_requests', 'target_reference', 'UPDATE')
     or has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.organization_memberships', 'status', 'UPDATE')
     or has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.workspace_memberships', 'status', 'UPDATE')
     or has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.file_mutation_approval_grants', 'input_digest', 'UPDATE')
     or has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.file_mutation_approval_grants', 'approver_user_id', 'UPDATE')
     or has_column_privilege('happy_execution_request_decision_rpc_owner',
      'private.file_mutation_approval_grants', 'consumed_at', 'UPDATE')
     or has_table_privilege('happy_execution_request_decision_rpc_owner',
      'private.file_mutation_approval_grants', 'DELETE')
     or has_table_privilege('happy_execution_request_decision_rpc_owner',
      'private.execution_request_approval_events', 'UPDATE,DELETE') then
    raise exception 'execution decision RPC owner has unexpected mutation privileges';
  end if;
  if has_function_privilege('anon',
      'public.decide_authenticated_execution_request(text,text,text)', 'EXECUTE')
     or has_function_privilege('service_role',
      'public.decide_authenticated_execution_request(text,text,text)', 'EXECUTE')
     or not has_function_privilege('authenticated',
      'public.decide_authenticated_execution_request(text,text,text)', 'EXECUTE') then
    raise exception 'execution decision RPC execute grants are not least-privilege';
  end if;
end
$decision_privileges$;
