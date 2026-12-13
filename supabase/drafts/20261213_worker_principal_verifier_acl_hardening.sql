-- HAPPY worker principal verifier ACL hardening.
-- Additive security migration: 0026 historically granted the identity helper
-- directly to the worker LOGIN role. Worker SECURITY DEFINER RPCs call it as
-- the fixed registry/scheduler owners; the LOGIN itself must not invoke it.
begin;

-- Revoke as the actual function owner so grantor/ownership semantics are exact.
set local role happy_worker_registry_owner;
revoke all on function private.happy_require_worker_principal(text)
  from public, anon, authenticated, service_role, happy_worker_dispatch;
grant execute on function private.happy_require_worker_principal(text)
  to happy_worker_scheduler_rpc_owner;
reset role;

-- Prevent future helper functions created by the registry owner from
-- inheriting PostgreSQL's default PUBLIC EXECUTE unless explicitly granted.
alter default privileges for role happy_worker_registry_owner in schema private
  revoke execute on functions from public;

do $assert_verifier_acl$
begin
  if not has_function_privilege(
       'happy_worker_scheduler_rpc_owner',
       'private.happy_require_worker_principal(text)', 'EXECUTE'
     ) then
    raise exception 'Scheduler RPC owner cannot invoke trusted worker principal verifier';
  end if;

  if has_function_privilege(
       'happy_worker_dispatch',
       'private.happy_require_worker_principal(text)', 'EXECUTE'
     )
     or has_function_privilege(
       'anon',
       'private.happy_require_worker_principal(text)', 'EXECUTE'
     )
     or has_function_privilege(
       'authenticated',
       'private.happy_require_worker_principal(text)', 'EXECUTE'
     )
     or has_function_privilege(
       'service_role',
       'private.happy_require_worker_principal(text)', 'EXECUTE'
     ) then
    raise exception 'Trusted worker principal verifier is directly executable by an untrusted role';
  end if;
end
$assert_verifier_acl$;

commit;
