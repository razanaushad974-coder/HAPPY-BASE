-- HAPPY Model B recovery discovery RPC.
-- DESIGN CANDIDATE ONLY. Apply only after the canonical chain and the two
-- immutable attempt/capability draft candidates on disposable local PG17.
--
-- Discovery is deliberately read-only and returns identifiers/status only.
-- It is not a recovery grant: the future mutation RPC must repeat every check.
-- Missing attempt rows and all post-start/terminal rows are surfaced only as
-- reconciliation-required; they are never treated as safe replay candidates.

begin;

alter table private.happy_dispatch_attempts enable row level security;
drop policy if exists happy_worker_attempt_head_select
  on private.happy_dispatch_attempts;
create policy happy_worker_attempt_head_select
  on private.happy_dispatch_attempts
  for select to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
  );
grant select on private.happy_dispatch_attempts
  to happy_worker_scheduler_rpc_owner;

create or replace function private.happy_worker_list_dispatch_recovery_candidates(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_limit integer default 20
)
returns table (
  candidate_status text,
  outbox_id uuid,
  mission_id text,
  task_id text,
  execution_request_id text,
  capability text,
  action text,
  lease_id uuid,
  fencing_token bigint,
  attempt integer,
  attempt_epoch bigint,
  attempt_expires_at timestamptz,
  idempotency_key text,
  payload_digest text,
  payload jsonb
)
language plpgsql
security definer
set search_path = pg_catalog
as $recovery_discovery$
declare
  v_actor uuid;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id,
    'CONTROL'
  );
  if v_actor is null or p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'INVALID_DISPATCH_RECOVERY_DISCOVERY'
      using errcode = '22023';
  end if;

  return query
  select
    case
      when a.outbox_id is null then 'RECONCILIATION_REQUIRED'
      when a.provider_started_at is not null or a.outcome_status is not null
        then 'RECONCILIATION_REQUIRED'
      when a.expires_at <= clock_timestamp() then 'RECOVERY_CANDIDATE'
      else 'BUSY'
    end::text,
    o.outbox_id,
    o.mission_id,
    o.task_id,
    o.execution_request_id,
    o.capability,
    o.action,
    o.lease_id,
    o.fencing_token,
    o.attempt,
    a.epoch,
    a.expires_at,
    case when a.outbox_id is not null and a.provider_started_at is null
      and a.outcome_status is null and a.expires_at <= clock_timestamp()
      then o.idempotency_key end,
    case when a.outbox_id is not null and a.provider_started_at is null
      and a.outcome_status is null and a.expires_at <= clock_timestamp()
      then o.payload_digest end,
    case when a.outbox_id is not null and a.provider_started_at is null
      and a.outcome_status is null and a.expires_at <= clock_timestamp()
      then o.payload end
  from public.happy_execution_dispatch_outbox o
  join public.happy_tenant_records m
    on m.organization_id = o.organization_id
   and m.workspace_id = o.workspace_id
   and m.user_id = o.user_id
   and m.entity_type = 'MISSION'
   and m.record_id = o.mission_id
  join public.happy_tenant_records t
    on t.organization_id = o.organization_id
   and t.workspace_id = o.workspace_id
   and t.user_id = o.user_id
   and t.entity_type = 'TASK'
   and t.record_id = o.task_id
  join private.execution_requests r
    on r.request_id = o.execution_request_id
   and r.organization_id = o.organization_id
   and r.workspace_id = o.workspace_id
   and r.requester_user_id = v_actor
   and r.executor_user_id = v_actor
   and r.mission_id = o.mission_id
   and r.task_id = o.task_id
  left join private.happy_dispatch_attempts a
    on a.organization_id = o.organization_id
   and a.workspace_id = o.workspace_id
   and a.user_id = o.user_id
   and a.outbox_id = o.outbox_id
  where o.organization_id = p_organization_id
    and o.workspace_id = p_workspace_id
    and o.user_id = v_actor
    and o.status = 'DISPATCHED'
    and m.data->>'status' in ('RUNNING','VERIFYING')
    and t.data->>'missionId' = o.mission_id
    and t.data->>'status' = 'RUNNING'
    and r.status in ('READY','RUNNING')
    and r.approval_status = 'APPROVED'
    and r.requires_approval is true
    and r.required_approval_role = 'FOUNDER'
    and r.decided_by is not null
    and r.decided_by not in (r.requester_user_id, r.executor_user_id)
    and r.decided_at is not null
    -- Return every eligible dispatched row so the CASE expression above can
    -- distinguish expired candidates, live BUSY attempts, and reconciliation
    -- states. Filtering to expired/terminal attempts here would hide BUSY rows
    -- and make the worker report a falsely empty recovery queue.
  order by o.updated_at asc, o.outbox_id asc
  limit p_limit;
end;
$recovery_discovery$;

revoke all on function private.happy_worker_list_dispatch_recovery_candidates(
  uuid,uuid,uuid,uuid,integer
) from public, anon, authenticated, service_role;
grant execute on function private.happy_worker_list_dispatch_recovery_candidates(
  uuid,uuid,uuid,uuid,integer
) to happy_worker_dispatch;

-- SECURITY DEFINER ownership is the non-login, non-BYPASSRLS scheduler owner.
grant create on schema private to happy_worker_scheduler_rpc_owner;
alter function private.happy_worker_list_dispatch_recovery_candidates(
  uuid,uuid,uuid,uuid,integer
) owner to happy_worker_scheduler_rpc_owner;
revoke create on schema private from happy_worker_scheduler_rpc_owner;

do $assert_recovery_discovery_acl$
declare
  v_count integer;
begin
  select count(*) into v_count
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid=p.pronamespace
   where n.nspname='private'
     and has_function_privilege('happy_worker_dispatch',p.oid,'EXECUTE');
  if v_count <> 22 then
    raise exception 'Worker RPC allowlist must contain exactly 22 functions after recovery discovery';
  end if;
  if has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_attempts','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_attempt_epochs','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_recovery_capabilities','SELECT') then
    raise exception 'Recovery discovery must not grant worker direct table reads';
  end if;
  if not has_function_privilege('happy_worker_dispatch',
       'private.happy_worker_list_dispatch_recovery_candidates(uuid,uuid,uuid,uuid,integer)',
       'EXECUTE')
     or has_function_privilege('anon',
       'private.happy_worker_list_dispatch_recovery_candidates(uuid,uuid,uuid,uuid,integer)',
       'EXECUTE')
     or has_function_privilege('authenticated',
       'private.happy_worker_list_dispatch_recovery_candidates(uuid,uuid,uuid,uuid,integer)',
       'EXECUTE')
     or has_function_privilege('service_role',
       'private.happy_worker_list_dispatch_recovery_candidates(uuid,uuid,uuid,uuid,integer)',
       'EXECUTE') then
    raise exception 'Recovery discovery RPC execution boundary is invalid';
  end if;
end
$assert_recovery_discovery_acl$;

commit;