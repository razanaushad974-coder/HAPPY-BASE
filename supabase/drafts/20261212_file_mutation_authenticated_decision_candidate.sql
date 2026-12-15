-- DESIGN-ONLY candidate. Do not apply to any shared or hosted Supabase project.
-- Adds the missing authenticated approver decision path to the isolated FILE-grant
-- candidate schema. The actor is derived exclusively from auth.uid().
-- Apply only after reconciling the candidate schema with HAPPY's canonical schema.

create table private.file_mutation_approval_decisions (
  decision_id uuid primary key default gen_random_uuid(),
  grant_id uuid not null unique
    references private.file_mutation_approval_grants(grant_id) on delete restrict,
  actor_user_id uuid not null references auth.users(id) on delete restrict,
  decision text not null check (decision in ('APPROVED','REJECTED')),
  reason text,
  occurred_at timestamptz not null
);

alter table private.file_mutation_approval_decisions enable row level security;
revoke all on private.file_mutation_approval_decisions from public, anon, authenticated, service_role;

create or replace function public.decide_file_mutation_approval_grant(
  p_grant_id uuid,
  p_decision text,
  p_reason text default null
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
  v_actor_user_id uuid;
  v_organization_id uuid;
  v_workspace_id uuid;
  v_request_id text;
  v_request private.execution_requests%rowtype;
  v_organization private.organizations%rowtype;
  v_workspace private.workspaces%rowtype;
  v_membership private.organization_memberships%rowtype;
  v_grant private.file_mutation_approval_grants%rowtype;
  v_now timestamptz;
begin
  -- Never accept the approver identity from RPC arguments or client metadata.
  v_actor_user_id := auth.uid();
  if v_actor_user_id is null
     or p_grant_id is null
     or p_decision is null
     or p_decision not in ('APPROVED','REJECTED')
     or (p_reason is not null and length(p_reason) > 2000) then
    return false;
  end if;

  -- Hint read only. All authoritative values are re-read under locks below.
  select g.organization_id, g.workspace_id, g.request_id
    into v_organization_id, v_workspace_id, v_request_id
    from private.file_mutation_approval_grants g
   where g.grant_id = p_grant_id
     and g.approver_user_id = v_actor_user_id;
  if not found then return false; end if;

  -- Match the consume RPC lock order to serialize membership/role revocation:
  -- organization -> workspace -> request -> organization membership -> grant.
  select o.* into v_organization
    from private.organizations o
   where o.organization_id = v_organization_id
   for update;
  if not found or v_organization.status <> 'ACTIVE' then return false; end if;

  select w.* into v_workspace
    from private.workspaces w
   where w.organization_id = v_organization_id
     and w.workspace_id = v_workspace_id
   for update;
  if not found or v_workspace.status <> 'ACTIVE' then return false; end if;

  select r.* into v_request
    from private.execution_requests r
   where r.request_id = v_request_id
   for update;
  if not found
     or v_request.status <> 'READY'
     or v_request.organization_id is distinct from v_organization_id
     or v_request.workspace_id is distinct from v_workspace_id then
    return false;
  end if;

  select m.* into v_membership
    from private.organization_memberships m
   where m.organization_id = v_organization_id
     and m.user_id = v_actor_user_id
   for update;
  if not found or v_membership.status <> 'ACTIVE' then return false; end if;

  select g.* into v_grant
    from private.file_mutation_approval_grants g
   where g.grant_id = p_grant_id
   for update;
  if not found
     or v_grant.status <> 'PENDING'
     or v_grant.decided_at is not null
     or v_grant.consumed_at is not null
     or v_grant.expires_at <= clock_timestamp()
     or v_grant.organization_id is distinct from v_organization_id
     or v_grant.workspace_id is distinct from v_workspace_id
     or v_grant.request_id is distinct from v_request.request_id
     or v_grant.task_id is distinct from v_request.task_id
     or v_grant.mission_id is distinct from v_request.mission_id
     or v_grant.requester_user_id is distinct from v_request.requester_user_id
     or v_grant.executor_user_id is distinct from v_request.executor_user_id
     or v_grant.approver_user_id is distinct from v_actor_user_id
     or v_grant.requester_user_id = v_actor_user_id
     or (v_grant.required_role = 'FOUNDER' and v_membership.role <> 'FOUNDER')
     or (v_grant.required_role = 'ADMIN' and v_membership.role not in ('FOUNDER','ADMIN')) then
    return false;
  end if;

  v_now := clock_timestamp();

  -- The grant trigger permits only the documented PENDING -> terminal decision.
  update private.file_mutation_approval_grants
     set status = p_decision,
         decided_at = v_now
   where grant_id = p_grant_id
     and status = 'PENDING'
     and decided_at is null
     and expires_at > v_now;
  if not found then return false; end if;

  insert into private.file_mutation_approval_decisions
    (grant_id, actor_user_id, decision, reason, occurred_at)
  values
    (p_grant_id, v_actor_user_id, p_decision, nullif(btrim(p_reason), ''), v_now);

  return true;
end;
$function$;

revoke all on function public.decide_file_mutation_approval_grant(uuid,text,text)
  from public, anon, service_role;
grant execute on function public.decide_file_mutation_approval_grant(uuid,text,text)
  to authenticated;

comment on function public.decide_file_mutation_approval_grant(uuid,text,text) is
  'DESIGN-ONLY candidate: authenticated, auth.uid()-bound, tenant-locked FILE grant decision. Requires schema reconciliation and isolated integration tests before adoption.';
