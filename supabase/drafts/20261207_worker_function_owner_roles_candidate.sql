-- HAPPY restricted SECURITY DEFINER owner-role bootstrap (DESIGN DRAFT ONLY).
-- Apply before the worker principal registry candidate so its RLS policies
-- can target happy_worker_registry_owner. This creates NOLOGIN roles only;
-- it creates no LOGINs, passwords, memberships, tenant grants, or API access.

begin;

do $roles$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'happy_worker_registry_owner') then
    create role happy_worker_registry_owner
      nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;

  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'happy_worker_scheduler_rpc_owner') then
    create role happy_worker_scheduler_rpc_owner
      nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
end
$roles$;

do $assert_roles$
declare
  v_role record;
begin
  for v_role in
    select rolname, rolcanlogin, rolinherit, rolsuper, rolcreatedb,
           rolcreaterole, rolreplication, rolbypassrls
      from pg_catalog.pg_roles
     where rolname in (
       'happy_worker_registry_owner',
       'happy_worker_scheduler_rpc_owner'
     )
  loop
    if v_role.rolcanlogin
       or v_role.rolinherit
       or v_role.rolsuper
       or v_role.rolcreatedb
       or v_role.rolcreaterole
       or v_role.rolreplication
       or v_role.rolbypassrls then
      raise exception 'HAPPY_WORKER_FUNCTION_OWNER_ROLE_NOT_RESTRICTED: %', v_role.rolname;
    end if;

    if exists (
      select 1
        from pg_catalog.pg_auth_members m
        join pg_catalog.pg_roles granted_role on granted_role.oid = m.roleid
        join pg_catalog.pg_roles member_role on member_role.oid = m.member
       where granted_role.rolname = v_role.rolname
          or member_role.rolname = v_role.rolname
    ) then
      raise exception 'HAPPY_WORKER_FUNCTION_OWNER_ROLE_HAS_MEMBERSHIP: %', v_role.rolname;
    end if;
  end loop;

  if (select count(*) from pg_catalog.pg_roles
       where rolname in ('happy_worker_registry_owner','happy_worker_scheduler_rpc_owner')) <> 2 then
    raise exception 'HAPPY_WORKER_FUNCTION_OWNER_ROLE_MISSING';
  end if;
end
$assert_roles$;

commit;
