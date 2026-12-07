-- HAPPY execution invocation ledger owner/RLS privilege plan (DESIGN DRAFT ONLY).
-- Apply only after the worker registry + scheduler owner candidates have been
-- independently reviewed and replayed in disposable PostgreSQL.
-- Reuses happy_worker_scheduler_rpc_owner: an existing NOLOGIN,
-- NOINHERIT, NOSUPERUSER, NOBYPASSRLS function owner. The table remains owned
-- by the migration/table owner; the function owner receives column-scoped
-- DML grants and is constrained by FORCE RLS. No worker LOGIN owns either.
-- DO NOT APPLY to hosted/shared/production Supabase.

begin;

-- The SECURITY DEFINER owner must be able to resolve the private schema,
-- call the DB-derived worker-scope policy, and lock/update the already
-- DISPATCHED outbox row through a dedicated tenant-scoped CONTROL policy.
grant usage on schema private, public to happy_worker_scheduler_rpc_owner;
-- Temporary CREATE is needed for ALTER TABLE/ALTER FUNCTION OWNER below.
grant create on schema private to happy_worker_scheduler_rpc_owner;
grant execute on function private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)
  to happy_worker_scheduler_rpc_owner;

-- The ledger RPCs lock the immutable dispatch envelope while claiming or
-- completing an invocation. The scheduler owner is not the outbox table
-- owner, so give it a tenant-scoped read and lock-only UPDATE policy.
drop policy if exists happy_execution_dispatch_outbox_scheduler_control_select
  on public.happy_execution_dispatch_outbox;
create policy happy_execution_dispatch_outbox_scheduler_control_select
  on public.happy_execution_dispatch_outbox
  for select to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
  );

drop policy if exists happy_execution_dispatch_outbox_scheduler_control_lock
  on public.happy_execution_dispatch_outbox;
create policy happy_execution_dispatch_outbox_scheduler_control_lock
  on public.happy_execution_dispatch_outbox
  for update to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
    and status = 'DISPATCHED'
  )
  with check (false);

grant select on public.happy_execution_dispatch_outbox
  to happy_worker_scheduler_rpc_owner;
grant update (status) on public.happy_execution_dispatch_outbox
  to happy_worker_scheduler_rpc_owner;

-- Keep the table under its migration/table owner. The SECURITY DEFINER role
-- is not the relation owner and therefore cannot bypass RLS through ownership.
alter table private.happy_execution_invocations
  force row level security;

drop policy if exists happy_execution_invocation_owner_control_select
  on private.happy_execution_invocations;
create policy happy_execution_invocation_owner_control_select
  on private.happy_execution_invocations
  for select to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
  );

drop policy if exists happy_execution_invocation_owner_verify_select
  on private.happy_execution_invocations;
create policy happy_execution_invocation_owner_verify_select
  on private.happy_execution_invocations
  for select to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'VERIFY'
    )
  );

drop policy if exists happy_execution_invocation_owner_control_insert
  on private.happy_execution_invocations;
create policy happy_execution_invocation_owner_control_insert
  on private.happy_execution_invocations
  for insert to happy_worker_scheduler_rpc_owner
  with check (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
    and status = 'IN_PROGRESS'
    and observation is null
    and completed_at is null
  );

drop policy if exists happy_execution_invocation_owner_control_update
  on private.happy_execution_invocations;
create policy happy_execution_invocation_owner_control_update
  on private.happy_execution_invocations
  for update to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
    and status = 'IN_PROGRESS'
  )
  with check (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
    and status = 'COMPLETED'
    and observation is not null
    and completed_at is not null
  );

-- VERIFY-only lookups use FOR SHARE. This lock-only UPDATE policy permits the
-- row lock but its false WITH CHECK prevents any actual row mutation.
-- CONTROL claims also lock a completed row to return its cached
-- observation. This lock-only policy keeps COMPLETED visible to SELECT FOR
-- UPDATE without widening the actual IN_PROGRESS -> COMPLETED transition.
drop policy if exists happy_execution_invocation_owner_control_lock
  on private.happy_execution_invocations;
create policy happy_execution_invocation_owner_control_lock
  on private.happy_execution_invocations
  for update to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
    and status in ('IN_PROGRESS','COMPLETED')
  )
  with check (false);

drop policy if exists happy_execution_invocation_owner_verify_lock
  on private.happy_execution_invocations;
create policy happy_execution_invocation_owner_verify_lock
  on private.happy_execution_invocations
  for update to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'VERIFY'
    )
    and status in ('IN_PROGRESS','COMPLETED')
  )
  with check (false);

-- No DELETE policy exists. The append-only trigger remains an independent
-- guard. No worker LOGIN receives direct relation privileges.
grant select on private.happy_execution_invocations
  to happy_worker_scheduler_rpc_owner;
grant insert (
  organization_id, workspace_id, user_id, outbox_id, idempotency_key,
  execution_request_id, payload_digest, provider_request_id, status, claim_token
) on private.happy_execution_invocations
  to happy_worker_scheduler_rpc_owner;
grant update (status, observation, completed_at, updated_at)
  on private.happy_execution_invocations
  to happy_worker_scheduler_rpc_owner;

-- Verify that the SECURITY DEFINER owner is not a login or RLS bypass role,
-- and that API/worker LOGINs have no direct table grants.
do $assert$
declare
  v_owner record;
begin
  select rolcanlogin, rolsuper, rolcreaterole, rolcreatedb,
         rolreplication, rolbypassrls
    into v_owner
    from pg_catalog.pg_roles
   where rolname = 'happy_worker_scheduler_rpc_owner';

  if not found
     or v_owner.rolcanlogin
     or v_owner.rolsuper
     or v_owner.rolcreaterole
     or v_owner.rolcreatedb
     or v_owner.rolreplication
     or v_owner.rolbypassrls then
    raise exception 'EXECUTION_INVOCATION_OWNER_ROLE_NOT_LEAST_PRIVILEGE';
  end if;

  if has_table_privilege('happy_worker_dispatch',
       'public.happy_execution_dispatch_outbox','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'public.happy_execution_dispatch_outbox','UPDATE')
     or has_table_privilege('happy_worker_verify',
       'public.happy_execution_dispatch_outbox','SELECT')
     or has_table_privilege('authenticated',
       'public.happy_execution_dispatch_outbox','SELECT')
     or has_table_privilege('service_role',
       'public.happy_execution_dispatch_outbox','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_execution_invocations','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_execution_invocations','INSERT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_execution_invocations','UPDATE')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_execution_invocations','DELETE')
     or has_table_privilege('authenticated',
       'private.happy_execution_invocations','SELECT')
     or has_table_privilege('service_role',
       'private.happy_execution_invocations','SELECT') then
    raise exception 'EXECUTION_INVOCATION_DIRECT_TABLE_GRANT_DETECTED';
  end if;
end
$assert$;

-- Transfer the SECURITY DEFINER entrypoints to the NOLOGIN owner. PostgreSQL
-- requires temporary CREATE on the containing schema for ALTER OWNER.
alter function private.happy_worker_claim_execution_invocation(
  uuid,uuid,uuid,uuid,uuid,text,text,text,text
) owner to happy_worker_scheduler_rpc_owner;
alter function private.happy_worker_complete_execution_invocation(
  uuid,uuid,uuid,uuid,uuid,text,text,uuid,jsonb
) owner to happy_worker_scheduler_rpc_owner;
alter function private.happy_worker_lookup_execution_invocation(
  uuid,uuid,uuid,uuid,text,text
) owner to happy_worker_scheduler_rpc_owner;
revoke create on schema private from happy_worker_scheduler_rpc_owner;

-- Keep public/API roles and service_role without EXECUTE. The separate
-- capability-aware grant candidate is the only worker EXECUTE grant path.
revoke all on function private.happy_worker_claim_execution_invocation(
  uuid,uuid,uuid,uuid,uuid,text,text,text,text
) from public, anon, authenticated, service_role;
revoke all on function private.happy_worker_complete_execution_invocation(
  uuid,uuid,uuid,uuid,uuid,text,text,uuid,jsonb
) from public, anon, authenticated, service_role;
revoke all on function private.happy_worker_lookup_execution_invocation(
  uuid,uuid,uuid,uuid,text,text
) from public, anon, authenticated, service_role;

commit;
