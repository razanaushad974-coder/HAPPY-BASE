-- HAPPY generic tenant-record RPC guard for mission/task graph integrity.
-- STATUS: DESIGN ONLY. NOT AN ORDERED MIGRATION. DO NOT APPLY TO HOSTED/SHARED/PRODUCTION.
--
-- The mission graph has dedicated atomic SECURITY DEFINER RPCs. Generic
-- single-record CRUD must not be a second mutation path for MISSION/TASK rows.
-- CREATE OR REPLACE preserves the already-reviewed function owners and ACLs.
-- Apply only after the canonical tenant-persistence migration and the atomic
-- mission graph RPC + owner candidates have been replayed in a disposable DB.

begin;

create or replace function public.happy_create_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_entity_type text,
  p_record_id text,
  p_data jsonb
)
returns public.happy_tenant_records
language plpgsql
security definer
set search_path = pg_catalog
as $create$
declare
  v_actor uuid;
  v_record public.happy_tenant_records%rowtype;
begin
  v_actor := private.happy_current_authenticated_user_id();
  if v_actor is null
     or not public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) then
    raise exception 'TENANT_SCOPE_DENIED' using errcode = '42501';
  end if;

  if p_data is null or jsonb_typeof(p_data) <> 'object'
     or p_record_id is null or length(btrim(p_record_id)) = 0 then
    raise exception 'INVALID_RECORD_INPUT' using errcode = '22023';
  end if;

  if p_entity_type in ('MISSION', 'TASK') then
    raise exception 'MISSION_TASK_WRITE_REQUIRES_ATOMIC_GRAPH_RPC'
      using errcode = '42501';
  end if;

  if p_entity_type = 'VERIFICATION' then
    raise exception 'VERIFICATION_WRITE_REQUIRES_TRUSTED_VERIFIER'
      using errcode = '42501';
  end if;

  insert into public.happy_tenant_records
    (organization_id, workspace_id, user_id, entity_type, record_id, version, data)
  values
    (p_organization_id, p_workspace_id, v_actor, p_entity_type, p_record_id, 1, p_data)
  returning * into v_record;

  return v_record;
end;
$create$;

create or replace function public.happy_update_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_entity_type text,
  p_record_id text,
  p_expected_version bigint,
  p_data jsonb
)
returns public.happy_tenant_records
language plpgsql
security definer
set search_path = pg_catalog
as $update$
declare
  v_actor uuid;
  v_record public.happy_tenant_records%rowtype;
  v_exists boolean;
begin
  v_actor := private.happy_current_authenticated_user_id();
  if v_actor is null
     or not public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) then
    raise exception 'TENANT_SCOPE_DENIED' using errcode = '42501';
  end if;

  if p_expected_version is null or p_expected_version < 1
     or p_data is null or jsonb_typeof(p_data) <> 'object'
     or p_record_id is null or length(btrim(p_record_id)) = 0 then
    raise exception 'INVALID_RECORD_INPUT' using errcode = '22023';
  end if;

  if p_entity_type in ('MISSION', 'TASK') then
    raise exception 'MISSION_TASK_WRITE_REQUIRES_ATOMIC_GRAPH_RPC'
      using errcode = '42501';
  end if;

  if p_entity_type in ('VERIFICATION', 'VERIFICATION_REQUEST', 'EVIDENCE') then
    raise exception 'IMMUTABLE_VERIFICATION_RECORD'
      using errcode = '42501';
  end if;

  update public.happy_tenant_records as r
     set data = p_data,
         version = r.version + 1,
         updated_at = clock_timestamp()
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.user_id = v_actor
     and r.entity_type = p_entity_type
     and r.record_id = p_record_id
     and r.version = p_expected_version
   returning r.* into v_record;

  if found then
    return v_record;
  end if;

  select exists (
    select 1
      from public.happy_tenant_records as r
     where r.organization_id = p_organization_id
       and r.workspace_id = p_workspace_id
       and r.user_id = v_actor
       and r.entity_type = p_entity_type
       and r.record_id = p_record_id
  ) into v_exists;

  if v_exists then
    raise exception 'VERSION_CONFLICT' using errcode = '40001';
  end if;

  raise exception 'RECORD_NOT_FOUND' using errcode = 'P0002';
end;
$update$;

create or replace function public.happy_delete_tenant_record(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_entity_type text,
  p_record_id text,
  p_expected_version bigint
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $delete$
declare
  v_actor uuid;
  v_deleted boolean;
  v_exists boolean;
begin
  v_actor := private.happy_current_authenticated_user_id();
  if v_actor is null
     or not public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) then
    raise exception 'TENANT_SCOPE_DENIED' using errcode = '42501';
  end if;

  if p_expected_version is null or p_expected_version < 1
     or p_record_id is null or length(btrim(p_record_id)) = 0 then
    raise exception 'INVALID_RECORD_INPUT' using errcode = '22023';
  end if;

  if p_entity_type in ('MISSION', 'TASK') then
    raise exception 'MISSION_TASK_WRITE_REQUIRES_ATOMIC_GRAPH_RPC'
      using errcode = '42501';
  end if;

  if p_entity_type in ('VERIFICATION', 'VERIFICATION_REQUEST', 'EVIDENCE') then
    raise exception 'IMMUTABLE_VERIFICATION_RECORD'
      using errcode = '42501';
  end if;

  delete from public.happy_tenant_records as r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.user_id = v_actor
     and r.entity_type = p_entity_type
     and r.record_id = p_record_id
     and r.version = p_expected_version
  returning true into v_deleted;

  if found then
    return true;
  end if;

  select exists (
    select 1
      from public.happy_tenant_records as r
     where r.organization_id = p_organization_id
       and r.workspace_id = p_workspace_id
       and r.user_id = v_actor
       and r.entity_type = p_entity_type
       and r.record_id = p_record_id
  ) into v_exists;

  if v_exists then
    raise exception 'VERSION_CONFLICT' using errcode = '40001';
  end if;

  return false;
end;
$delete$;

commit;
