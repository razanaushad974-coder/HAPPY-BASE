#!/usr/bin/env bash
set -euo pipefail

# The 31-migration chain extends authenticated tenant bootstrap, execution-
# capability enforcement, and restricted NOLOGIN dispatch-role RPC grants.

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

verify_migration_checksums() {
  local expected_count="$1"
  local checksum_file="docs/security/supabase-staging-migration-checksums.sha256"
  local checksum_count migration_paths checksum_paths

  if [[ ! -s "$checksum_file" ]]; then
    echo "Missing migration checksum manifest: $checksum_file" >&2
    return 1
  fi

  checksum_count="$(grep -Ec '^[a-f0-9]{64}  supabase/migrations/[^[:space:]]+[.]sql$' "$checksum_file" || true)"
  if [[ "$checksum_count" != "$expected_count" ]]; then
    echo "Expected $expected_count migration checksums; found $checksum_count." >&2
    return 1
  fi

  migration_paths="$(find supabase/migrations -maxdepth 1 -type f -name '*.sql' -printf '%p\n' | LC_ALL=C sort)"
  checksum_paths="$(awk '{print $2}' "$checksum_file" | LC_ALL=C sort)"
  if [[ "$migration_paths" != "$checksum_paths" ]]; then
    echo "Migration files and checksum manifest do not contain the same exact path set." >&2
    return 1
  fi

  if ! sha256sum --check "$checksum_file"; then
    echo "Migration checksum verification failed; refusing to append or accept the chain." >&2
    return 1
  fi
}

if [[ -e supabase/config.toml || -d supabase/migrations ]]; then
  existing_count="$(find supabase/migrations -maxdepth 1 -type f -name '*.sql' 2>/dev/null | wc -l | tr -d ' ')"
  # The current branch carries the reviewed 31-migration chain. Preserve every
  # SQL file; complete the manifest and checksums only after validating the exact
  # appended migration filenames. This is metadata reconciliation, not SQL rewrite.
  if [[ -f supabase/config.toml && "$existing_count" == "32" \
        && -n "$(find supabase/migrations -maxdepth 1 -type f -name '*_0032_worker_principal_verifier_acl_hardening.sql' -print -quit)" \
        && -n "$(grep -F '0032_worker_principal_verifier_acl_hardening.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    verify_migration_checksums 32 || exit 6
    echo "Validated the exact 32-migration chain; preserve SQL and checksums."
    exit 0
  fi

  if [[ -f supabase/config.toml && "$existing_count" == "31" \
        && -s supabase/migrations/20261208210000_0027_authenticated_tenant_record_reads.sql \
        && -s supabase/migrations/20261209120000_0028_execution_request_membership_recheck.sql \
        && -s supabase/migrations/20261210100000_0029_restrict_generic_system_record_creation.sql \
        && -s supabase/migrations/20261210110000_0030_protect_system_records_from_generic_mutation.sql \
        && -s supabase/migrations/20261211101627_0031_worker_login_role.sql \
        && -n "$(grep -F '20261208210000_0027_authenticated_tenant_record_reads.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    verify_migration_checksums 31 || exit 6
    # Append ACL hardening only after the pre-existing 31-file checksum gate passes.
    if [[ -s supabase/drafts/20261213_worker_principal_verifier_acl_hardening.sql \
          && -z "$(find supabase/migrations -maxdepth 1 -type f -name '*_0032_worker_principal_verifier_acl_hardening.sql' -print -quit)" ]]; then
      supabase migration new "0032_worker_principal_verifier_acl_hardening"
      hardening_file="$(find supabase/migrations -maxdepth 1 -type f -name '*_0032_worker_principal_verifier_acl_hardening.sql' -print -quit)"
      [[ -n "$hardening_file" ]] || { echo "Supabase CLI did not create migration 0032." >&2; exit 4; }
      cp supabase/drafts/20261213_worker_principal_verifier_acl_hardening.sql "$hardening_file"
      generated_hardening="$(basename "$hardening_file")"
      sed -i "/^## Explicit exclusions/i | 32 | ${generated_hardening} | 20261213_worker_principal_verifier_acl_hardening.sql |" docs/security/supabase-staging-migration-chain.md
    fi

    rows_file="$(mktemp)"
    grep -Fq '20261209120000_0028_execution_request_membership_recheck.sql' docs/security/supabase-staging-migration-chain.md || printf '%s\\n' '| 28 | `20261209120000_0028_execution_request_membership_recheck.sql` | `direct reviewed membership recheck migration` |' >> "$rows_file"
    grep -Fq '20261210100000_0029_restrict_generic_system_record_creation.sql' docs/security/supabase-staging-migration-chain.md || printf '%s\\n' '| 29 | `20261210100000_0029_restrict_generic_system_record_creation.sql` | `direct reviewed system-record creation guard` |' >> "$rows_file"
    grep -Fq '20261210110000_0030_protect_system_records_from_generic_mutation.sql' docs/security/supabase-staging-migration-chain.md || printf '%s\\n' '| 30 | `20261210110000_0030_protect_system_records_from_generic_mutation.sql` | `direct reviewed system-record mutation guard` |' >> "$rows_file"
    grep -Fq '20261211101627_0031_worker_login_role.sql' docs/security/supabase-staging-migration-chain.md || printf '%s\\n' '| 31 | `20261211101627_0031_worker_login_role.sql` | `direct reviewed NOLOGIN worker role bootstrap` |' >> "$rows_file"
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
    sed -i 's/27-migration ordered source chain/32-migration ordered source chain/' docs/security/supabase-staging-migration-chain.md
    sed -i 's/31-migration ordered source chain/32-migration ordered source chain/' docs/security/supabase-staging-migration-chain.md
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Validated the exact 32-migration chain; appended reviewed ACL hardening and reconciled manifest/checksums."
    exit 0
  fi

  if [[ -f supabase/config.toml && "$existing_count" == "26" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/migrations/20261208200000_0026_worker_dispatch_rpc_grants.sql \
        && -n "$(grep -F '20261208200000_0026_worker_dispatch_rpc_grants.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Complete committed 26-migration chain detected; preserve SQL and refresh checksums."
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
 "$checksum_file" || true)"
  if [[ "$checksum_count" != "$expected_count" ]]; then
    echo "Expected $expected_count migration checksums; found $checksum_count." >&2
    return 1
  fi

  migration_paths="$(find supabase/migrations -maxdepth 1 -type f -name '*.sql' -printf '%p\\n' | LC_ALL=C sort)"
  checksum_paths="$(awk '{print $2}' "$checksum_file" | LC_ALL=C sort)"
  if [[ "$migration_paths" != "$checksum_paths" ]]; then
    echo "Migration files and checksum manifest do not contain the same exact path set." >&2
    return 1
  fi

  if ! sha256sum --check "$checksum_file"; then
    echo "Migration checksum verification failed; refusing to append or accept the chain." >&2
    return 1
  fi
}

if [[ -e supabase/config.toml || -d supabase/migrations ]]; then
  existing_count="$(find supabase/migrations -maxdepth 1 -type f -name '*.sql' 2>/dev/null | wc -l | tr -d ' ')"
  # The current branch carries the reviewed 31-migration chain. Preserve every
  # SQL file; complete the manifest and checksums only after validating the exact
  # appended migration filenames. This is metadata reconciliation, not SQL rewrite.
  if [[ -f supabase/config.toml && "$existing_count" == "32" \
        && -n "$(find supabase/migrations -maxdepth 1 -type f -name '*_0032_worker_principal_verifier_acl_hardening.sql' -print -quit)" \
        && -n "$(grep -F '0032_worker_principal_verifier_acl_hardening.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    echo "Validated the exact 32-migration chain; preserve SQL and checksums."
    exit 0
  fi

  if [[ -f supabase/config.toml && "$existing_count" == "31" \
        && -s supabase/migrations/20261208210000_0027_authenticated_tenant_record_reads.sql \
        && -s supabase/migrations/20261209120000_0028_execution_request_membership_recheck.sql \
        && -s supabase/migrations/20261210100000_0029_restrict_generic_system_record_creation.sql \
        && -s supabase/migrations/20261210110000_0030_protect_system_records_from_generic_mutation.sql \
        && -s supabase/migrations/20261211101627_0031_worker_login_role.sql \
        && -n "$(grep -F '20261208210000_0027_authenticated_tenant_record_reads.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    # Append ACL hardening only after the pre-existing 31-file checksum gate passes.
    if [[ -s supabase/drafts/20261213_worker_principal_verifier_acl_hardening.sql \
          && -z "$(find supabase/migrations -maxdepth 1 -type f -name '*_0032_worker_principal_verifier_acl_hardening.sql' -print -quit)" ]]; then
      supabase migration new "0032_worker_principal_verifier_acl_hardening"
      hardening_file="$(find supabase/migrations -maxdepth 1 -type f -name '*_0032_worker_principal_verifier_acl_hardening.sql' -print -quit)"
      [[ -n "$hardening_file" ]] || { echo "Supabase CLI did not create migration 0032." >&2; exit 4; }
      cp supabase/drafts/20261213_worker_principal_verifier_acl_hardening.sql "$hardening_file"
      generated_hardening="$(basename "$hardening_file")"
      sed -i "/^## Explicit exclusions/i | 32 | ${generated_hardening} | 20261213_worker_principal_verifier_acl_hardening.sql |" docs/security/supabase-staging-migration-chain.md
    fi

    rows_file="$(mktemp)"
    grep -Fq '20261209120000_0028_execution_request_membership_recheck.sql' docs/security/supabase-staging-migration-chain.md || printf '%s\\n' '| 28 | `20261209120000_0028_execution_request_membership_recheck.sql` | `direct reviewed membership recheck migration` |' >> "$rows_file"
    grep -Fq '20261210100000_0029_restrict_generic_system_record_creation.sql' docs/security/supabase-staging-migration-chain.md || printf '%s\\n' '| 29 | `20261210100000_0029_restrict_generic_system_record_creation.sql` | `direct reviewed system-record creation guard` |' >> "$rows_file"
    grep -Fq '20261210110000_0030_protect_system_records_from_generic_mutation.sql' docs/security/supabase-staging-migration-chain.md || printf '%s\\n' '| 30 | `20261210110000_0030_protect_system_records_from_generic_mutation.sql` | `direct reviewed system-record mutation guard` |' >> "$rows_file"
    grep -Fq '20261211101627_0031_worker_login_role.sql' docs/security/supabase-staging-migration-chain.md || printf '%s\\n' '| 31 | `20261211101627_0031_worker_login_role.sql` | `direct reviewed NOLOGIN worker role bootstrap` |' >> "$rows_file"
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
    sed -i 's/27-migration ordered source chain/32-migration ordered source chain/' docs/security/supabase-staging-migration-chain.md
    sed -i 's/31-migration ordered source chain/32-migration ordered source chain/' docs/security/supabase-staging-migration-chain.md
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Validated the exact 32-migration chain; appended reviewed ACL hardening and reconciled manifest/checksums."
    exit 0
  fi

  if [[ -f supabase/config.toml && "$existing_count" == "26" \
        && -f docs/security/supabase-staging-migration-chain.md \
        && -f docs/security/supabase-staging-migration-checksums.sha256 \
        && -s supabase/migrations/20261208200000_0026_worker_dispatch_rpc_grants.sql \
        && -n "$(grep -F '20261208200000_0026_worker_dispatch_rpc_grants.sql' docs/security/supabase-staging-migration-chain.md)" ]]; then
    sha256sum supabase/migrations/*.sql > docs/security/supabase-staging-migration-checksums.sha256
    echo "Complete committed 26-migration chain detected; preserve SQL and refresh checksums."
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
