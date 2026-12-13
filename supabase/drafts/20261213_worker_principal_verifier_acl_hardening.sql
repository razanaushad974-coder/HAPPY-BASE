-- HAPPY worker principal verifier ACL hardening.
-- Additive security migration: CREATE OR REPLACE resets default PUBLIC EXECUTE.
-- Keep the SECURITY DEFINER helper callable only by the reviewed scheduler
-- function owner; worker LOGIN and API roles must not invoke it directly.
begin;

revoke all on function private.happy_require_worker_principal(text)
  from public, anon, authenticated, service_role, happy_worker_dispatch;

grant execute on function private.happy_require_worker_principal(text)
  to happy_worker_scheduler_rpc_owner;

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
