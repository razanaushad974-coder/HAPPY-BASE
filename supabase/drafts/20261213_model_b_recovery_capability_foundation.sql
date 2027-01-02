-- HAPPY Model B recovery capability storage foundation.
-- DESIGN CANDIDATE ONLY. Do not apply to hosted/staging/production Supabase.
-- Depends on:
--   * canonical worker principal registry and CONTROL tenant-scope helper;
--   * happy_worker_scheduler_rpc_owner and its RLS/column grants;
--   * immutable private.happy_dispatch_attempt_epochs from the dispatch-attempt candidate.
--
-- This file creates no RPC and grants no direct table access to the worker
-- LOGIN/NOLOGIN role. Dedicated recovery RPCs and exact ACL allowlisting are
-- a separate reviewed candidate.

begin;

create table if not exists private.happy_dispatch_recovery_capabilities (
  capability_id uuid primary key,
  capability_digest bytea not null unique
    check (octet_length(capability_digest) = 32),
  organization_id uuid not null,
  workspace_id uuid not null,
  user_id uuid not null,
  worker_principal_id uuid not null
    references private.happy_worker_principal_registry(worker_principal_id)
    on delete restrict,
  mission_id text not null check (length(btrim(mission_id)) > 0),
  task_id text not null check (length(btrim(task_id)) > 0),
  outbox_id uuid not null,
  execution_request_id text not null check (length(btrim(execution_request_id)) > 0),
  attempt_id uuid not null,
  epoch bigint not null check (epoch >= 1),
  claim_token uuid not null,
  owner_id text not null check (length(btrim(owner_id)) > 0),
  original_lease_id uuid not null,
  original_fencing_token bigint not null check (original_fencing_token >= 1),
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  foreign key (organization_id, workspace_id, user_id, outbox_id)
    references public.happy_execution_dispatch_outbox
      (organization_id, workspace_id, user_id, outbox_id)
    on delete restrict,
  foreign key (execution_request_id)
    references private.execution_requests(request_id)
    on delete restrict,
  -- Bind authority to the immutable epoch, never merely to the mutable head.
  foreign key (
    organization_id, workspace_id, user_id, outbox_id,
    mission_id, task_id, execution_request_id,
    attempt_id, epoch, claim_token, owner_id,
    original_lease_id, original_fencing_token
  ) references private.happy_dispatch_attempt_epochs (
    organization_id, workspace_id, user_id, outbox_id,
    mission_id, task_id, execution_request_id,
    attempt_id, epoch, claim_token, owner_id,
    original_lease_id, original_fencing_token
  ) on delete restrict,
  check (expires_at > issued_at),
  check (expires_at <= issued_at + interval '5 minutes'),
  check (consumed_at is null or revoked_at is null),
  check (consumed_at is null or consumed_at >= issued_at),
  check (revoked_at is null or revoked_at >= issued_at)
);

-- One currently unconsumed/unrevoked capability per dispatch. Expired
-- capabilities must be explicitly revoked under the recovery transaction
-- before a replacement capability is issued; history remains append-only.
create unique index if not exists happy_dispatch_recovery_one_active_idx
  on private.happy_dispatch_recovery_capabilities
    (organization_id, workspace_id, user_id, outbox_id)
  where consumed_at is null and revoked_at is null;

create index if not exists happy_dispatch_recovery_principal_idx
  on private.happy_dispatch_recovery_capabilities
    (worker_principal_id, expires_at)
  where consumed_at is null and revoked_at is null;

alter table private.happy_dispatch_recovery_capabilities enable row level security;
revoke all on private.happy_dispatch_recovery_capabilities
  from public, anon, authenticated, service_role, happy_worker_dispatch;

-- Only the SECURITY DEFINER scheduler RPC owner can access this table.
-- The owner role is still subject to tenant-scope RLS; it is not BYPASSRLS.
drop policy if exists happy_worker_recovery_capability_select
  on private.happy_dispatch_recovery_capabilities;
create policy happy_worker_recovery_capability_select
  on private.happy_dispatch_recovery_capabilities
  for select to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
  );

drop policy if exists happy_worker_recovery_capability_insert
  on private.happy_dispatch_recovery_capabilities;
create policy happy_worker_recovery_capability_insert
  on private.happy_dispatch_recovery_capabilities
  for insert to happy_worker_scheduler_rpc_owner
  with check (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
    and consumed_at is null
    and revoked_at is null
    and expires_at > clock_timestamp()
  );

drop policy if exists happy_worker_recovery_capability_update
  on private.happy_dispatch_recovery_capabilities;
create policy happy_worker_recovery_capability_update
  on private.happy_dispatch_recovery_capabilities
  for update to happy_worker_scheduler_rpc_owner
  -- UPDATE ... FOR UPDATE must still be able to lock a consumed capability
  -- while delivering its outcome. The immutable guard trigger below rejects
  -- every mutation once consumed/revoked, and column grants remain narrow.
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
  )
  with check (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
  );

grant select, insert on private.happy_dispatch_recovery_capabilities
  to happy_worker_scheduler_rpc_owner;
grant update (consumed_at, revoked_at, updated_at)
  on private.happy_dispatch_recovery_capabilities
  to happy_worker_scheduler_rpc_owner;

create or replace function private.happy_guard_dispatch_recovery_capability()
returns trigger
language plpgsql
set search_path = pg_catalog
as $recovery_capability_guard$
begin
  if tg_op = 'DELETE' then
    raise exception 'DISPATCH_RECOVERY_CAPABILITY_APPEND_ONLY'
      using errcode = '55000';
  end if;

  if new.capability_id is distinct from old.capability_id
     or new.capability_digest is distinct from old.capability_digest
     or new.organization_id is distinct from old.organization_id
     or new.workspace_id is distinct from old.workspace_id
     or new.user_id is distinct from old.user_id
     or new.worker_principal_id is distinct from old.worker_principal_id
     or new.mission_id is distinct from old.mission_id
     or new.task_id is distinct from old.task_id
     or new.outbox_id is distinct from old.outbox_id
     or new.execution_request_id is distinct from old.execution_request_id
     or new.attempt_id is distinct from old.attempt_id
     or new.epoch is distinct from old.epoch
     or new.claim_token is distinct from old.claim_token
     or new.owner_id is distinct from old.owner_id
     or new.original_lease_id is distinct from old.original_lease_id
     or new.original_fencing_token is distinct from old.original_fencing_token
     or new.issued_at is distinct from old.issued_at
     or new.expires_at is distinct from old.expires_at
     or new.created_at is distinct from old.created_at then
    raise exception 'DISPATCH_RECOVERY_CAPABILITY_BINDING_IMMUTABLE'
      using errcode = '55000';
  end if;

  if new.updated_at <= old.updated_at then
    raise exception 'DISPATCH_RECOVERY_CAPABILITY_UPDATED_AT_MUST_ADVANCE'
      using errcode = '55000';
  end if;

  -- Exactly one irreversible transition is permitted: ACTIVE -> CONSUMED
  -- or ACTIVE -> REVOKED. A capability cannot be both, reset, or rewritten.
  if old.consumed_at is not null or old.revoked_at is not null
     or (new.consumed_at is null and new.revoked_at is null)
     or (new.consumed_at is not null and new.revoked_at is not null)
     or (new.consumed_at is not null and new.consumed_at < old.issued_at)
     or (new.revoked_at is not null and new.revoked_at < old.issued_at) then
    raise exception 'DISPATCH_RECOVERY_CAPABILITY_ILLEGAL_TRANSITION'
      using errcode = '55000';
  end if;

  return new;
end;
$recovery_capability_guard$;

revoke all on function private.happy_guard_dispatch_recovery_capability()
  from public, anon, authenticated, service_role, happy_worker_dispatch;

drop trigger if exists happy_dispatch_recovery_capability_guard
  on private.happy_dispatch_recovery_capabilities;
create trigger happy_dispatch_recovery_capability_guard
before update or delete on private.happy_dispatch_recovery_capabilities
for each row execute function private.happy_guard_dispatch_recovery_capability();

comment on table private.happy_dispatch_recovery_capabilities is
  'Model B one-time recovery authority. Stores only SHA-256 token digests; binds one tenant, trusted worker principal, dispatch attempt epoch, original lease/fencing snapshot, and immutable outbox/request.';

-- Static privilege assertions: no API role or worker runtime role may access
-- the capability table directly. The RPC owner receives only required columns.
do $assert_recovery_capability_acl$
begin
  if has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_recovery_capabilities','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_recovery_capabilities','INSERT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_recovery_capabilities','UPDATE')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_recovery_capabilities','DELETE')
     or has_table_privilege('anon',
       'private.happy_dispatch_recovery_capabilities','SELECT')
     or has_table_privilege('authenticated',
       'private.happy_dispatch_recovery_capabilities','SELECT')
     or has_table_privilege('service_role',
       'private.happy_dispatch_recovery_capabilities','SELECT') then
    raise exception 'Recovery capability table must remain inaccessible outside its RPC owner';
  end if;

  if not has_table_privilege('happy_worker_scheduler_rpc_owner',
       'private.happy_dispatch_recovery_capabilities','SELECT')
     or not has_table_privilege('happy_worker_scheduler_rpc_owner',
       'private.happy_dispatch_recovery_capabilities','INSERT')
     or not has_column_privilege('happy_worker_scheduler_rpc_owner',
       'private.happy_dispatch_recovery_capabilities','consumed_at','UPDATE')
     or not has_column_privilege('happy_worker_scheduler_rpc_owner',
       'private.happy_dispatch_recovery_capabilities','revoked_at','UPDATE')
     or has_column_privilege('happy_worker_scheduler_rpc_owner',
       'private.happy_dispatch_recovery_capabilities','capability_digest','UPDATE')
     or has_column_privilege('happy_worker_scheduler_rpc_owner',
       'private.happy_dispatch_recovery_capabilities','worker_principal_id','UPDATE') then
    raise exception 'Recovery capability RPC owner grants are incomplete or too broad';
  end if;
end
$assert_recovery_capability_acl$;

commit;