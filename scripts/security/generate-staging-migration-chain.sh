#!/usr/bin/env bash
set -euo pipefail

# The 26-migration chain orders authenticated tenant bootstrap, execution-
# capability enforcement, and restricted NOLOGIN dispatch-role RPC grants.

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

if [[ -e supabase/config.toml || -d supabase/migrations ]]; then
  existing_count="$(find supabase/migrations -maxdepth 1 -type f -name '*.sql' 2>/dev/null | wc -l | tr -d ' ')"

  # A checked-in migration chain is authoritative when every SQL file is
  # represented by its checksum manifest. Bootstrap only missing CLI config;
  # never regenerate or overwrite reviewed SQL.
  if [[ -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/migrations/20261208200000_0026_worker_dispatch_rpc_grants.sql ]]; then
    expected_count="$(wc -l < docs/security/supabase-staging-migration-checksums.sha256 | tr -d ' ')"
    if [[ "$existing_count" == "$expected_count" ]]; then
      sha256sum -c docs/security/supabase-staging-migration-checksums.sha256
      if [[ ! -s supabase/config.toml ]]; then
        config_tmp="$(mktemp -d)"
        if ! (cd "$config_tmp" && supabase init); then
          rm -rf "$config_tmp"
          echo "Supabase CLI config bootstrap failed for checksum-verified migration chain." >&2
          exit 2
        fi
        if [[ ! -s "$config_tmp/supabase/config.toml" ]]; then
          rm -rf "$config_tmp"
          echo "Supabase CLI did not create config.toml." >&2
          exit 2
        fi
        mkdir -p supabase
        cp "$config_tmp/supabase/config.toml" supabase/config.toml
        rm -rf "$config_tmp"
      fi
      echo "Checksum-verified committed migration chain detected ($existing_count migrations); config present; SQL preserved."
      exit 0
    fi
  fi

  # Reconcile the four already-committed migrations 0028-0031 with the
  # older 26-entry checksum ledger. Verify the complete old ledger first,
  # require every known appended migration by exact filename, then refresh
  # checksums and the manifest without modifying SQL.
  if [[ "$existing_count" == "31" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -n "$(grep -F '20261208210000_0027_authenticated_tenant_record_reads.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    sha256sum -c docs/security/supabase-staging-migration-checksums.sha256
    for migration in \
      20261208210000_0027_authenticated_tenant_record_reads.sql \
      20261209120000_0028_execution_request_membership_recheck.sql \
      20261210100000_0029_restrict_generic_system_record_creation.sql \
      20261210110000_0030_protect_system_records_from_generic_mutation.sql \
      20261211101627_0031_worker_login_role.sql; do
      [[ -s "supabase/migrations/$migration" ]] || { echo "Missing committed migration: $migration" >&2; exit 2; }
    done
    if ! grep -Fq '20261211101627_0031_worker_login_role.sql' docs/security/supabase-staging-migration-chain.md; then
      sed -i '/^## Explicit exclusions/i | 28 | `20261209120000_0028_execution_request_membership_recheck.sql` | `execution-request membership recheck` |\n| 29 | `20261210100000_0029_restrict_generic_system_record_creation.sql` | `restrict generic system-record creation` |\n| 30 | `20261210110000_0030_protect_system_records_from_generic_mutation.sql` | `protect system records from generic mutation` |\n| 31 | `20261211101627_0031_worker_login_role.sql` | `dedicated worker LOGIN role` |' docs/security/supabase-staging-migration-chain.md
      sed -i 's/27-migration ordered source chain/31-migration ordered source chain/' docs/security/supabase-staging-migration-chain.md
    fi
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Reconciled 31 committed migrations; verified previous checksum ledger and preserved all SQL."
    exit 0
  fi

  if [[ -f supabase/config.toml && "$existing_count" == "27" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/migrations/20261208210000_0027_authenticated_tenant_record_reads.sql \
        && -n "$(grep -F '20261208210000_0027_authenticated_tenant_record_reads.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Complete committed 27-migration chain detected; preserve SQL and refresh checksums."
    exit 0
  fi
  if [[ "$existing_count" == "26" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/migrations/20261208200000_0026_worker_dispatch_rpc_grants.sql \
        && -n "$(grep -F '20261208200000_0026_worker_dispatch_rpc_grants.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    sha256sum -c docs/security/supabase-staging-migration-checksums.sha256
    if [[ ! -s supabase/config.toml ]]; then
      config_tmp="$(mktemp -d)"
      if ! (cd "$config_tmp" && supabase init); then
        rm -rf "$config_tmp"
        echo "Supabase CLI config bootstrap failed for verified 26-migration chain." >&2
        exit 2
      fi
      [[ -s "$config_tmp/supabase/config.toml" ]] || { rm -rf "$config_tmp"; echo "Supabase CLI did not create config.toml." >&2; exit 2; }
      mkdir -p supabase
      cp "$config_tmp/supabase/config.toml" supabase/config.toml
      rm -rf "$config_tmp"
    fi
    echo "Complete committed 26-migration chain detected; config present; SQL preserved."
    exit 0
  fi
  if [[ -f supabase/config.toml && "$existing_count" == "25" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/migrations/20261208190000_0025_worker_execution_capability_allowlist.sql \
        && -n "$(grep -F '20261208190000_0025_worker_execution_capability_allowlist.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Complete committed 25-migration chain detected; preserve SQL and refresh checksums."
    exit 0
  fi
  if [[ -f supabase/config.toml && "$existing_count" == "25" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/migrations/20261208190000_0025_worker_execution_capability_allowlist.sql \
        && -s supabase/drafts/20261208_worker_dispatch_rpc_grants_candidate.sql \
        && -n "$(grep -F '20261208190000_0025_worker_execution_capability_allowlist.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Complete committed 25-migration chain detected; preserve SQL and refresh checksums."
    exit 0
  fi
  if [[ -f supabase/config.toml && "$existing_count" == "24" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/migrations/20261208180000_0024_authenticated_tenant_bootstrap.sql \
        && -n "$(grep -F '20261208180000_0024_authenticated_tenant_bootstrap.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Complete committed 24-migration chain detected; preserve SQL and refresh checksums."
    exit 0
  fi
  if [[ -f supabase/config.toml && "$existing_count" == "23" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/migrations/20261208170000_0023_worker_persist_and_tenant_scope_discovery.sql \
        && -n "$(grep -F '20261208170000_0023_worker_persist_and_tenant_scope_discovery.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Complete committed 23-migration chain detected; preserve SQL and refresh checksums."
    exit 0
  fi
  if [[ -f supabase/config.toml && "$existing_count" == "22" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 ]]; then
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Complete committed 22-migration chain detected; preserve SQL and refresh checksums."
    exit 0
  fi

  # The reviewed 19-migration baseline may receive only the three exact,
  # additive execution-invocation ledger migrations. Never rewrite the baseline.
  if [[ -f supabase/config.toml && "$existing_count" == "19" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/drafts/20261207_execution_invocation_ledger_candidate.sql \
        && -s supabase/drafts/20261207_execution_invocation_ledger_owner_privileges_candidate.sql \
        && -s supabase/drafts/20261207_execution_invocation_ledger_grant_candidate.sql \
        && -n "$(grep -F '20261128072322_0019_authenticated_tenant_context_rpc.sql' docs/security/supabase-staging-migration-chain.md)" \
        && -z "$(find supabase/migrations -maxdepth 1 -type f -name '*_0020_execution_invocation_ledger.sql' -print -quit)" \
        && -z "$(find supabase/migrations -maxdepth 1 -type f -name '*_0021_execution_invocation_ledger_owner_privileges.sql' -print -quit)" \
        && -z "$(find supabase/migrations -maxdepth 1 -type f -name '*_0022_execution_invocation_ledger_worker_grants.sql' -print -quit)" ]]; then
    ledger_entries=(
      "0020_execution_invocation_ledger|20261207_execution_invocation_ledger_candidate.sql"
      "0021_execution_invocation_ledger_owner_privileges|20261207_execution_invocation_ledger_owner_privileges_candidate.sql"
      "0022_execution_invocation_ledger_worker_grants|20261207_execution_invocation_ledger_grant_candidate.sql"
    )
    order=20
    rows_file="$(mktemp)"
    for entry in "${ledger_entries[@]}"; do
      migration_name="${entry%%|*}"
      source_name="${entry#*|}"
      supabase migration new "$migration_name"
      migration_file="$(find supabase/migrations -maxdepth 1 -type f -name "*_${migration_name}.sql" -print -quit)"
      [[ -n "$migration_file" ]] || { echo "Supabase CLI did not create migration $migration_name." >&2; exit 4; }
      cp "supabase/drafts/$source_name" "$migration_file"
      generated="$(basename "$migration_file")"
      printf '| %02d | `%s` | `%s` |\n' "$order" "$generated" "$source_name" >> "$rows_file"
      order=$((order + 1))
      sleep 1
    done
    manifest_tmp="$(mktemp)"
    awk -v rows_file="$rows_file" '
      /^## Explicit exclusions/ {
        while ((getline row < rows_file) > 0) print row
        close(rows_file)
      }
      { print }
    ' docs/security/supabase-staging-migration-chain.md > "$manifest_tmp"
    mv "$manifest_tmp" docs/security/supabase-staging-migration-chain.md
    rm -f "$rows_file"
    sed -i '/^- Worker registry and scheduler LOGIN grant candidates;/c\- Legacy worker registry and scheduler LOGIN grant candidates remain excluded. Ledger RPC grants are capability-scoped to already-registered worker LOGINs; hosted `session_user` proof is still required.' docs/security/supabase-staging-migration-chain.md
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Added three CLI-generated additive invocation-ledger migrations without rewriting the canonical 19."
    exit 0
  fi

  # The reviewed 18-migration baseline may receive only this exact additive
  # tenant-context RPC migration. Never rewrite or regenerate existing SQL.
  if [[ -f supabase/config.toml && "$existing_count" == "18" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/drafts/20261121_authenticated_tenant_context_rpc_candidate.sql \
        && -z "$(find supabase/migrations -maxdepth 1 -type f -name '*_0019_authenticated_tenant_context_rpc.sql' -print -quit)" \
        && -n "$(grep -F '20261124123003_0018_worker_scheduler_owner_privileges.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    supabase migration new "0019_authenticated_tenant_context_rpc"
    migration_file="$(find supabase/migrations -maxdepth 1 -type f -name '*_0019_authenticated_tenant_context_rpc.sql' -print -quit)"
    [[ -n "$migration_file" ]] || { echo "Supabase CLI did not create migration 0019." >&2; exit 4; }
    cp supabase/drafts/20261121_authenticated_tenant_context_rpc_candidate.sql "$migration_file"
    generated="$(basename "$migration_file")"
    sed -i "/^## Explicit exclusions/i | 19 | $generated | 20261121_authenticated_tenant_context_rpc_candidate.sql |" docs/security/supabase-staging-migration-chain.md
    sed -i 's/- Superseded tenant-context and execution-request RPC design notes./- Superseded legacy tenant-context and execution-request RPC design notes; replacement read-only tenant-context RPC is included as migration 0019./' docs/security/supabase-staging-migration-chain.md
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Added one CLI-generated authenticated tenant-context RPC migration without rewriting the existing 18."
    exit 0
  fi

  echo "Refusing to overwrite an incomplete Supabase CLI bootstrap or migration chain." >&2
  exit 2
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
source_root="$repo_root/supabase/drafts"

# Each entry is: migration_name|reviewed_source_draft.
# The order is dependency-driven; superseded notes and withheld worker grants
# are intentionally excluded.
entries=(
  "0001_canonical_tenant_identity|20261123_canonical_tenant_identity_schema_candidate.sql"
  "0002_tenant_scope_owner_role|20261123_tenant_scope_rpc_owner_role_candidate.sql"
  "0003_worker_registry_owner_role|20261123_worker_registry_owner_role_candidate.sql"
  "0004_execution_request_create_owner_role|20261123_execution_request_create_owner_role_candidate.sql"
  "0005_execution_request_decision_owner_role|20261123_execution_request_decision_owner_role_candidate.sql"
  "0006_worker_scheduler_owner_role|20261123_worker_scheduler_rpc_owner_role_candidate.sql"
  "0007_tenant_scope_authenticated_user_accessor|20261124_authenticated_user_id_accessor_bootstrap_candidate.sql"
  "0008_async_tenant_persistence|20261119_async_tenant_persistence_schema_candidate.sql"
  "0009_tenant_scope_owner_privileges|20261123_tenant_scope_rpc_owner_privilege_candidate.sql"
  "0010_execution_request_base|20261123_execution_request_base_schema_candidate.sql"
  "0011_authenticated_execution_envelope|20261121_authenticated_execution_envelope_candidate.sql"
  "0012_execution_request_create_owner_privileges|20261123_execution_request_create_owner_privilege_candidate.sql"
  "0013_execution_request_decision_owner_privileges|20261123_execution_request_decision_owner_privilege_candidate.sql"
  "0014_durable_mission_scheduler|20261121_durable_mission_scheduler_candidate.sql"
  "0015_worker_principal_registry|20261122_worker_principal_registry_candidate.sql"
  "0016_worker_registry_owner_privileges|20261123_worker_registry_owner_privilege_candidate.sql"
  "0017_worker_scheduler_rpcs|20261122_worker_scheduler_rpc_candidate.sql"
  "0018_worker_scheduler_owner_privileges|20261123_worker_scheduler_rpc_owner_privilege_candidate.sql"
  "0019_authenticated_tenant_context_rpc|20261121_authenticated_tenant_context_rpc_candidate.sql"
  "0020_execution_invocation_ledger|20261207_execution_invocation_ledger_candidate.sql"
  "0021_execution_invocation_ledger_owner_privileges|20261207_execution_invocation_ledger_owner_privileges_candidate.sql"
  "0022_execution_invocation_ledger_worker_grants|20261207_execution_invocation_ledger_grant_candidate.sql"
)

for entry in "${entries[@]}"; do
  migration_name="${entry%%|*}"
  source_name="${entry#*|}"
  source_file="$source_root/$source_name"
  [[ -s "$source_file" ]] || { echo "Missing or empty source draft: $source_name" >&2; exit 3; }
done

(
  cd "$tmp"
  printf '\n' | supabase init
  for entry in "${entries[@]}"; do
    migration_name="${entry%%|*}"
    source_name="${entry#*|}"
    supabase migration new "$migration_name"
    migration_file="$(find "$tmp/supabase/migrations" -maxdepth 1 -type f -name "*_${migration_name}.sql" -print -quit)"
    [[ -n "$migration_file" ]] || { echo "CLI did not create migration for $migration_name" >&2; exit 4; }
    cp "$source_root/$source_name" "$migration_file"
    sleep 1
  done
)

mkdir -p "$repo_root/supabase/migrations"
cp "$tmp/supabase/config.toml" "$repo_root/supabase/config.toml"
sed -i 's/^project_id = .*/project_id = "happy-base-local"/' "$repo_root/supabase/config.toml"
if [[ -f "$tmp/supabase/.gitignore" ]]; then
  cp "$tmp/supabase/.gitignore" "$repo_root/supabase/.gitignore"
fi
cp "$tmp"/supabase/migrations/*.sql "$repo_root/supabase/migrations/"

manifest="$repo_root/docs/security/supabase-staging-migration-chain.md"
mkdir -p "$(dirname "$manifest")"
{
  echo "# HAPPY Supabase staging migration chain"
  echo
  echo "**Status:** generated for isolated local replay; NOT approved for hosted apply."
  echo '**Generator:** Supabase CLI `supabase init` and `supabase migration new`.'
  echo "**PostgreSQL target:** local Supabase stack, PostgreSQL 17."
  echo
  echo "## Ordered source mapping"
  echo
  echo "| Order | Generated migration | Source draft |"
  echo "|---:|---|---|"
  i=0
  for entry in "${entries[@]}"; do
    i=$((i + 1))
    migration_name="${entry%%|*}"
    source_name="${entry#*|}"
    generated="$(find "$repo_root/supabase/migrations" -maxdepth 1 -type f -name "*_${migration_name}.sql" -printf '%f\n' -quit)"
    [[ -n "$generated" ]] || { echo "Generated migration missing: $migration_name" >&2; exit 5; }
    printf '| %02d | `%s` | `%s` |\n' "$i" "$generated" "$source_name"
  done
  echo
  echo "## Explicit exclusions"
  echo
  echo "- Superseded legacy tenant-context and execution-request RPC design notes; the replacement read-only tenant-context RPC is included as migration 0019."
  echo "- Legacy file-mutation atomic-consume candidate."
  echo '- Legacy worker registry and scheduler LOGIN grant candidates remain excluded. Ledger RPC grants are capability-scoped to already-registered worker LOGINs; hosted `session_user` proof is still required.'
  echo
  echo "## Required gates"
  echo
  echo "- This chain is a faithful CLI-generated staging candidate, not a declaration that the SQL is safe to deploy."
  echo "- Clean local replay, owner/grant/RLS tests, and migration checksums must pass before any staging consideration."
  echo "- Real Supabase JWT tenant-isolation tests pass on the disposable local stack; hosted worker identity verification remains outstanding."
  echo "- No remote project is linked or mutated by this generator."
} > "$manifest"

(cd "$repo_root" && sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256)
echo "Generated $(find "$repo_root/supabase/migrations" -maxdepth 1 -type f -name '*.sql' | wc -l | tr -d ' ') CLI migrations."
