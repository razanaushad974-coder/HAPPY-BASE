#!/usr/bin/env bash
set -euo pipefail
trap 'rc=$?; printf "ERROR: Model B recovery foundation integration line %s failed (exit %s): %s\\n" "$LINENO" "$rc" "$BASH_COMMAND" >&2; exit "$rc"' ERR

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
if [[ -z "${DB_URL:-}" ]]; then
  command -v supabase >/dev/null 2>&1 || { echo "Supabase CLI is required to discover the disposable local DB URL." >&2; exit 1; }
  eval "$(supabase status --output env)"
fi
: "${DB_URL:?DB_URL must point to the disposable local Supabase database}"
case "$DB_URL" in
  *127.0.0.1*|*localhost*|*::1*) ;;
  *) echo "Refusing non-local database URL; this harness is disposable-local only." >&2; exit 1 ;;
esac
psql=(psql "$DB_URL" -X -v ON_ERROR_STOP=1)

VERIFIER_ACL_SQL="$ROOT_DIR/supabase/drafts/20261213_worker_principal_verifier_acl_hardening.sql"
ATTEMPT_SQL="$ROOT_DIR/supabase/drafts/20261212_worker_dispatch_attempt_epoch_candidate.sql"
CAPABILITY_SQL="$ROOT_DIR/supabase/drafts/20261213_model_b_recovery_capability_foundation.sql"
DISCOVERY_SQL="$ROOT_DIR/supabase/drafts/20261214_model_b_recovery_discovery_rpc.sql"
RECOVERY_ISSUE_SQL="$ROOT_DIR/supabase/drafts/20261215_model_b_recovery_capability_issue_rpc.sql"
RECOVERED_START_SQL="$ROOT_DIR/supabase/drafts/20261216_model_b_recovered_provider_start_rpc.sql"
RECOVERED_HEARTBEAT_SQL="$ROOT_DIR/supabase/drafts/20261217_model_b_recovered_heartbeat_rpc.sql"
RECOVERED_OUTCOME_SQL="$ROOT_DIR/supabase/drafts/20261218_model_b_recovered_outcome_rpc.sql"
for sql_file in "$VERIFIER_ACL_SQL" "$ATTEMPT_SQL" "$CAPABILITY_SQL" "$DISCOVERY_SQL" "$RECOVERY_ISSUE_SQL" "$RECOVERED_START_SQL" "$RECOVERED_HEARTBEAT_SQL" "$RECOVERED_OUTCOME_SQL"; do
  [[ -f "$sql_file" ]] || { echo "Missing Model B candidate SQL: $sql_file" >&2; exit 1; }
done

version="$("${psql[@]}" -Atc "show server_version_num")"
if [[ "$version" != 17* ]]; then
  echo "Model B integration requires PostgreSQL 17; found $version" >&2
  exit 1
fi

# These are draft-only changes applied after a clean canonical migration replay
# to a disposable local Supabase database. No hosted endpoint is accepted here.
"${psql[@]}" -f "$VERIFIER_ACL_SQL"
"${psql[@]}" -f "$ATTEMPT_SQL"
"${psql[@]}" -f "$CAPABILITY_SQL"
"${psql[@]}" -f "$DISCOVERY_SQL"
"${psql[@]}" -f "$RECOVERY_ISSUE_SQL"
"${psql[@]}" -f "$RECOVERED_START_SQL"
"${psql[@]}" -f "$RECOVERED_HEARTBEAT_SQL"
"${psql[@]}" -f "$RECOVERED_OUTCOME_SQL"

"${psql[@]}" <<'SQL'
do $model_b_schema_assertions$
declare
  v_fk_count integer;
  v_trigger_count integer;
  v_rpc_count integer;
  v_column_count integer;
begin
  if not exists (
    select 1 from pg_class c
    join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='private' and c.relname='happy_dispatch_attempt_epochs'
      and c.relkind='r' and c.relrowsecurity
  ) then
    raise exception 'MODEL_B_EPOCH_LEDGER_RLS_MISSING';
  end if;
  if not exists (
    select 1 from pg_class c
    join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='private' and c.relname='happy_dispatch_recovery_capabilities'
      and c.relkind='r' and c.relrowsecurity
  ) then
    raise exception 'MODEL_B_CAPABILITY_RLS_MISSING';
  end if;

  select count(*) into v_fk_count
    from pg_constraint c
    join pg_class child on child.oid=c.conrelid
    join pg_namespace child_ns on child_ns.oid=child.relnamespace
    join pg_class parent on parent.oid=c.confrelid
    join pg_namespace parent_ns on parent_ns.oid=parent.relnamespace
   where c.contype='f' and c.convalidated
     and child_ns.nspname='private'
     and child.relname='happy_dispatch_recovery_capabilities'
     and parent_ns.nspname='private'
     and parent.relname='happy_dispatch_attempt_epochs'
     and pg_get_constraintdef(c.oid) like '%mission_id%'
     and pg_get_constraintdef(c.oid) like '%task_id%'
     and pg_get_constraintdef(c.oid) like '%execution_request_id%'
     and pg_get_constraintdef(c.oid) like '%original_lease_id%'
     and pg_get_constraintdef(c.oid) like '%original_fencing_token%';
  if v_fk_count <> 2 then
    raise exception 'MODEL_B_CAPABILITY_SOURCE_AND_TARGET_IMMUTABLE_EPOCH_COMPOSITE_FKS_MISSING';
  end if;

  select count(*) into v_trigger_count
    from pg_trigger t
    join pg_class c on c.oid=t.tgrelid
    join pg_namespace n on n.oid=c.relnamespace
   where not t.tgisinternal and n.nspname='private'
     and ((c.relname='happy_dispatch_attempt_epochs'
       and t.tgname='happy_dispatch_attempt_epoch_immutable')
       or (c.relname='happy_dispatch_attempts'
       and t.tgname in ('happy_dispatch_attempt_epoch_insert','happy_dispatch_attempt_epoch_takeover')));
  if v_trigger_count <> 3 then
    raise exception 'MODEL_B_IMMUTABLE_EPOCH_TRIGGERS_MISSING';
  end if;

  if has_table_privilege('happy_worker_dispatch','private.happy_dispatch_attempt_epochs','SELECT')
     or has_table_privilege('happy_worker_dispatch','private.happy_dispatch_attempt_epochs','INSERT')
     or has_table_privilege('happy_worker_dispatch','private.happy_dispatch_attempt_epochs','UPDATE')
     or has_table_privilege('happy_worker_dispatch','private.happy_dispatch_attempt_epochs','DELETE')
     or has_table_privilege('happy_worker_dispatch','private.happy_dispatch_recovery_capabilities','SELECT')
     or has_table_privilege('happy_worker_dispatch','private.happy_dispatch_recovery_capabilities','INSERT')
     or has_table_privilege('happy_worker_dispatch','private.happy_dispatch_recovery_capabilities','UPDATE')
     or has_table_privilege('happy_worker_dispatch','private.happy_dispatch_recovery_capabilities','DELETE') then
    raise exception 'MODEL_B_WORKER_DIRECT_TABLE_PRIVILEGE_LEAK';
  end if;

  if has_table_privilege('anon','private.happy_dispatch_recovery_capabilities','SELECT')
     or has_table_privilege('authenticated','private.happy_dispatch_recovery_capabilities','SELECT')
     or has_table_privilege('service_role','private.happy_dispatch_recovery_capabilities','SELECT') then
    raise exception 'MODEL_B_API_ROLE_CAPABILITY_READ_LEAK';
  end if;

  if not has_table_privilege('happy_worker_scheduler_rpc_owner','private.happy_dispatch_attempt_epochs','SELECT')
     or not has_table_privilege('happy_worker_scheduler_rpc_owner','private.happy_dispatch_recovery_capabilities','SELECT')
     or not has_table_privilege('happy_worker_scheduler_rpc_owner','private.happy_dispatch_recovery_capabilities','INSERT')
     or not has_column_privilege('happy_worker_scheduler_rpc_owner','private.happy_dispatch_recovery_capabilities','consumed_at','UPDATE')
     or not has_column_privilege('happy_worker_scheduler_rpc_owner','private.happy_dispatch_recovery_capabilities','revoked_at','UPDATE')
     or has_column_privilege('happy_worker_scheduler_rpc_owner','private.happy_dispatch_recovery_capabilities','capability_digest','UPDATE')
     or has_column_privilege('happy_worker_scheduler_rpc_owner','private.happy_dispatch_recovery_capabilities','worker_principal_id','UPDATE') then
    raise exception 'MODEL_B_RPC_OWNER_PRIVILEGE_BOUNDARY_INVALID';
  end if;

  select count(*) into v_column_count
    from information_schema.columns
   where table_schema='private'
     and table_name='happy_dispatch_recovery_capabilities'
     and column_name in ('capability_token','raw_token','token_value');
  if v_column_count <> 0 then
    raise exception 'MODEL_B_RAW_CAPABILITY_TOKEN_STORAGE_FORBIDDEN';
  end if;

  select count(*) into v_rpc_count
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
   where n.nspname='private'
     and p.proname in (
       'happy_worker_claim_dispatch_attempt',
       'happy_worker_mark_dispatch_provider_start_intent',
       'happy_worker_heartbeat_dispatch_attempt',
       'happy_worker_record_dispatch_attempt_outcome',
       'happy_worker_list_dispatch_recovery_candidates',
       'happy_worker_recover_dispatch_attempt',
       'happy_worker_mark_recovered_provider_start_intent',
       'happy_worker_heartbeat_recovered_dispatch_attempt',
       'happy_worker_record_recovered_dispatch_outcome'
     )
     and has_function_privilege('happy_worker_dispatch',p.oid,'EXECUTE');
  if v_rpc_count <> 9 then
    raise exception 'MODEL_B_DISPATCH_ATTEMPT_RECOVERY_DISCOVERY_ISSUE_START_HEARTBEAT_AND_OUTCOME_RPC_ALLOWLIST_INCOMPLETE';
  end if;

  if not exists (
    select 1 from pg_constraint c
    join pg_class t on t.oid=c.conrelid
    join pg_namespace n on n.oid=t.relnamespace
    where n.nspname='private'
      and t.relname='happy_dispatch_recovery_capabilities'
      and c.conname='happy_dispatch_recovery_target_epoch_fk'
      and c.contype='f' and c.convalidated
  ) then
    raise exception 'MODEL_B_RECOVERY_CAPABILITY_TARGET_EPOCH_FK_MISSING';
  end if;

  if not exists (
    select 1 from information_schema.columns
     where table_schema='private'
       and table_name='happy_dispatch_recovery_capabilities'
       and column_name='recovered_attempt_id'
       and is_nullable='NO'
  ) or not exists (
    select 1 from information_schema.columns
     where table_schema='private'
       and table_name='happy_dispatch_recovery_capabilities'
       and column_name='recovered_epoch'
       and is_nullable='NO'
  ) then
    raise exception 'MODEL_B_RECOVERY_CAPABILITY_TARGET_BINDING_COLUMNS_MISSING';
  end if;

  if not exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace
    join pg_roles r on r.oid=p.proowner
    where n.nspname='private'
      and p.proname='happy_worker_recover_dispatch_attempt'
      and p.prosecdef
      and r.rolname='happy_worker_scheduler_rpc_owner'
  ) then
    raise exception 'MODEL_B_RECOVERY_ISSUE_RPC_OWNER_OR_SECURITY_DEFINER_INVALID';
  end if;


  if not exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace
    join pg_roles r on r.oid=p.proowner
    where n.nspname='private'
      and p.proname='happy_worker_mark_recovered_provider_start_intent'
      and p.prosecdef
      and r.rolname='happy_worker_scheduler_rpc_owner'
  ) then
    raise exception 'MODEL_B_RECOVERED_START_RPC_OWNER_OR_SECURITY_DEFINER_INVALID';
  end if;


  if not exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace
    join pg_roles r on r.oid=p.proowner
    where n.nspname='private'
      and p.proname='happy_worker_heartbeat_recovered_dispatch_attempt'
      and p.prosecdef
      and r.rolname='happy_worker_scheduler_rpc_owner'
  ) then
    raise exception 'MODEL_B_RECOVERED_HEARTBEAT_RPC_OWNER_OR_SECURITY_DEFINER_INVALID';
  end if;


  if not has_column_privilege('happy_worker_scheduler_rpc_owner',
       'private.happy_dispatch_attempts','outcome_status','UPDATE')
     or not has_column_privilege('happy_worker_scheduler_rpc_owner',
       'private.happy_dispatch_attempts','outcome','UPDATE') then
    raise exception 'MODEL_B_RECOVERED_OUTCOME_ATTEMPT_COLUMN_GRANTS_MISSING';
  end if;

  if not exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace
    join pg_roles r on r.oid=p.proowner
    where n.nspname='private'
      and p.proname='happy_worker_record_recovered_dispatch_outcome'
      and p.prosecdef
      and r.rolname='happy_worker_scheduler_rpc_owner'
  ) then
    raise exception 'MODEL_B_RECOVERED_OUTCOME_RPC_OWNER_OR_SECURITY_DEFINER_INVALID';
  end if;

end
$model_b_schema_assertions$;

select 'MODEL_B_RECOVERY_FOUNDATION_SCHEMA_AND_ACL: PASS';
SQL

bash -n "$ROOT_DIR/scripts/security/postgres-model-b-recovery-rpc-integration.sh"
echo "Model B immutable epoch and capability foundation PostgreSQL 17 integration: PASS"
DB_URL="$DB_URL" bash "$ROOT_DIR/scripts/security/postgres-model-b-recovery-rpc-integration.sh"
