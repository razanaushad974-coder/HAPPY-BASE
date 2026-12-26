-- Authenticated, founder-scoped read-only inbox for durable execution requests.
-- Does not expose request input payloads and does not dispatch work.
begin;

create or replace function public.list_authenticated_pending_execution_requests(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_limit integer default 25
)
returns table (
  request_id text,
  task_id text,
  mission_id text,
  requester_user_id uuid,
  capability text,
  action text,
  risk text,
  target_reference jsonb,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = pg_catalog
as $function$
  select
    r.request_id,
    r.task_id,
    r.mission_id,
    r.requester_user_id,
    r.capability,
    r.action,
    r.risk,
    r.target_reference,
    r.created_at
  from private.execution_requests r
  where r.organization_id = p_organization_id
    and r.workspace_id = p_workspace_id
    and r.status = 'WAITING_APPROVAL'
    and r.approval_status = 'PENDING'
    and r.required_approval_role = 'FOUNDER'
    and r.requires_approval is true
    and r.requester_user_id <> private.happy_current_authenticated_user_id()
    and private.happy_is_active_founder_approval_scope(p_organization_id,p_workspace_id)
  order by r.created_at asc, r.request_id asc
  limit greatest(1, least(coalesce(p_limit,25),50));
$function$;

grant create on schema public to happy_execution_request_decision_rpc_owner;
alter function public.list_authenticated_pending_execution_requests(uuid,uuid,integer)
  owner to happy_execution_request_decision_rpc_owner;
revoke create on schema public from happy_execution_request_decision_rpc_owner;
revoke all on function public.list_authenticated_pending_execution_requests(uuid,uuid,integer)
  from public, anon, service_role;
grant execute on function public.list_authenticated_pending_execution_requests(uuid,uuid,integer)
  to authenticated;

do $assert$
declare v_owner name;
begin
  select pg_catalog.pg_get_userbyid(proowner) into v_owner
    from pg_catalog.pg_proc
   where oid = 'public.list_authenticated_pending_execution_requests(uuid,uuid,integer)'::regprocedure;
  if v_owner <> 'happy_execution_request_decision_rpc_owner' then
    raise exception 'Execution request inbox RPC owner mismatch';
  end if;
  if has_function_privilege('anon',
       'public.list_authenticated_pending_execution_requests(uuid,uuid,integer)','EXECUTE')
     or has_function_privilege('service_role',
       'public.list_authenticated_pending_execution_requests(uuid,uuid,integer)','EXECUTE') then
    raise exception 'Execution request inbox RPC exposed to forbidden API role';
  end if;
  if not has_table_privilege('happy_execution_request_decision_rpc_owner',
       'private.execution_requests','SELECT') then
    raise exception 'Execution request inbox owner lacks request read privilege';
  end if;
end
$assert$;

commit;
