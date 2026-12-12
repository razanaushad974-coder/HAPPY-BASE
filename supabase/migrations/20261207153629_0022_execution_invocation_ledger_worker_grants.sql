-- HAPPY execution invocation ledger RPC grants (DESIGN DRAFT ONLY).
-- Depends on 20261207_execution_invocation_ledger_candidate.sql and the
-- reviewed worker principal registry. Does not grant direct table access.
-- DO NOT APPLY to hosted/shared/production Supabase without separate approval.

begin;

do $execution_invocation_rpc_grants$
declare
  v_login_role text;
  v_capabilities text[];
begin
  for v_login_role, v_capabilities in
    select p.db_login_role, p.capabilities
      from private.happy_worker_principal_registry p
      join pg_catalog.pg_roles r on r.rolname = p.db_login_role
     where r.rolcanlogin = true
       and r.rolsuper = false
       and r.rolcreaterole = false
       and r.rolcreatedb = false
       and r.rolreplication = false
       and r.rolbypassrls = false
       and p.enabled = true
       and p.activated_at is not null
       and p.revoked_at is null
  loop
    if v_capabilities @> array['CONTROL']::text[]
       or v_capabilities @> array['VERIFY']::text[] then
      -- Schema USAGE is required to resolve the narrowly granted RPCs; it
      -- conveys no direct table privileges.
      execute format('grant usage on schema private to %I', v_login_role);
    end if;
    if v_capabilities @> array['CONTROL']::text[] then
      execute format(
        'grant execute on function private.happy_worker_claim_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,text,text) to %I',
        v_login_role
      );
      execute format(
        'grant execute on function private.happy_worker_complete_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,uuid,jsonb) to %I',
        v_login_role
      );
    end if;
    if v_capabilities @> array['VERIFY']::text[] then
      execute format(
        'grant execute on function private.happy_worker_lookup_execution_invocation(uuid,uuid,uuid,uuid,text,text) to %I',
        v_login_role
      );
    end if;
  end loop;
end;
$execution_invocation_rpc_grants$;

-- Verification required in disposable PostgreSQL:
-- * CONTROL role can claim/complete but cannot lookup unless also VERIFY.
-- * VERIFY role can lookup but cannot claim/complete unless also CONTROL.
-- * Neither role can SELECT/INSERT/UPDATE/DELETE invocation or outbox tables.
-- * PUBLIC, anon, authenticated and service_role have no EXECUTE grants.
-- * Revoked/disabled worker registrations fail inside every SECURITY DEFINER RPC.

commit;
