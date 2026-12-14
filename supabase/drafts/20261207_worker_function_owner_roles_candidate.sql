-- SUPERSEDED ASSERTION ONLY.
-- Canonical NOLOGIN owner roles are provisioned by migrations:
--   20261124122934_0003_worker_registry_owner_role.sql
--   20261124122940_0006_worker_scheduler_owner_role.sql
-- Do not create or re-own these roles in a second candidate.
BEGIN;
DO $assert$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT rolname,rolcanlogin,rolinherit,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
    FROM pg_catalog.pg_roles
    WHERE rolname IN ('happy_worker_registry_owner','happy_worker_scheduler_rpc_owner')
  LOOP
    IF r.rolcanlogin OR r.rolinherit OR r.rolsuper OR r.rolcreatedb
       OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls THEN
      RAISE EXCEPTION 'HAPPY_CANONICAL_WORKER_OWNER_ROLE_UNSAFE: %',r.rolname;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles granted_role ON granted_role.oid=m.roleid
      JOIN pg_catalog.pg_roles member_role ON member_role.oid=m.member
      WHERE granted_role.rolname=r.rolname AND member_role.rolname='postgres'
    ) THEN
      RAISE EXCEPTION 'HAPPY_CANONICAL_OWNER_ROLE_NOT_GRANTED_TO_MIGRATION_EXECUTOR: %',r.rolname;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_catalog.pg_roles
      WHERE rolname IN ('happy_worker_registry_owner','happy_worker_scheduler_rpc_owner')) <> 2 THEN
    RAISE EXCEPTION 'HAPPY_CANONICAL_WORKER_OWNER_ROLE_MISSING';
  END IF;
END
$assert$;
COMMIT;
