#!/usr/bin/env bash
set -euo pipefail
if [[ -z "$DB_URL" ]]; then echo "DB_URL is required" >&2; exit 1; fi
case "$DB_URL" in *127.0.0.1*|*localhost*|*::1*) ;; *) echo "Local DB only" >&2; exit 1;; esac
for c in psql openssl python3; do command -v "$c" >/dev/null; done
local_sql() { psql "$DB_URL" -X -v ON_ERROR_STOP=1 "$@"; }
tmp="$(mktemp -d)"; chmod 700 "$tmp"; trap 'rm -rf "$tmp"' EXIT

fixture="$(local_sql -At -F '|' -c "
select p.worker_principal_id::text,g.organization_id::text,g.workspace_id::text,g.user_id::text,
       o.outbox_id::text,o.mission_id,o.task_id,o.execution_request_id,o.lease_id::text,
       o.fencing_token::text,l.owner_id
from private.happy_worker_principal_registry p
join private.happy_worker_tenant_grants g using(worker_principal_id)
join public.happy_execution_dispatch_outbox o
  on o.organization_id=g.organization_id and o.workspace_id=g.workspace_id and o.user_id=g.user_id
join public.happy_mission_task_leases l
  on l.organization_id=o.organization_id and l.workspace_id=o.workspace_id and l.user_id=o.user_id
 and l.mission_id=o.mission_id and l.task_id=o.task_id and l.lease_id=o.lease_id
where p.worker_principal_id='33333333-3333-4333-8333-333333333333'
  and o.outbox_id='66666666-6666-4666-8666-666666666666'
limit 1")"
[[ -n "$fixture" ]] || { echo "Worker-login fixture missing" >&2; exit 1; }
IFS='|' read -r principal org workspace user outbox mission task request lease fence original_owner <<< "$fixture"

password="$(openssl rand -hex 32)"
local_sql -v password="$password" <<'SQL'
alter role happy_worker_staging_ai login password :'password';
SQL
worker_url="$(python3 - "$DB_URL" "$password" <<'PY'
import sys
from urllib.parse import urlsplit,urlunsplit,quote
u=urlsplit(sys.argv[1]); host=u.hostname or "127.0.0.1"; port=u.port or 5432
print(urlunsplit((u.scheme or "postgresql","happy_worker_staging_ai:"+quote(sys.argv[2],safe="")+"@"+host+":"+str(port),u.path or "/postgres","","")))
PY
)"
worker_sql() { psql "$worker_url" -X -v ON_ERROR_STOP=1 "$@"; }
worker_identity="$(worker_sql -At -F '|' -c "select session_user::text,current_user::text,(select rolcanlogin from pg_catalog.pg_roles where rolname='happy_worker_dispatch')::text,(select rolcanlogin from pg_catalog.pg_roles where rolname='happy_worker_staging_ai')::text,(select (rolsuper or rolbypassrls) from pg_catalog.pg_roles where rolname='happy_worker_staging_ai')::text,pg_catalog.pg_has_role(session_user,'happy_worker_dispatch','USAGE')::text,pg_catalog.pg_has_role(session_user,'happy_worker_dispatch','SET')::text,pg_catalog.has_table_privilege(session_user,'public.happy_tenant_records','SELECT')::text,pg_catalog.has_table_privilege(session_user,'public.happy_tenant_records','INSERT')::text,pg_catalog.has_table_privilege(session_user,'public.happy_tenant_records','UPDATE')::text,pg_catalog.has_table_privilege(session_user,'public.happy_tenant_records','DELETE')::text")"
[[ "$worker_identity" == "happy_worker_staging_ai|happy_worker_staging_ai|false|true|false|true|false|false|false|false|false" ]] || {
  echo "Worker LOGIN / NOLOGIN dispatch / inherited RPC-only privilege boundary mismatch: $worker_identity" >&2; exit 1;
}

local_sql -v principal="$principal" -v org="$org" -v workspace="$workspace" \
  -v user="$user" -v mission="$mission" -v task="$task" -v request="$request" -v outbox="$outbox" <<'SQL'
update private.organizations set status='ACTIVE' where organization_id=:'org';
update private.workspaces set status='ACTIVE' where workspace_id=:'workspace';
update private.organization_memberships set status='ACTIVE' where organization_id=:'org' and user_id=:'user';
update private.workspace_memberships set status='ACTIVE' where organization_id=:'org' and workspace_id=:'workspace' and user_id=:'user';
update private.happy_worker_principal_registry set db_login_role='happy_worker_staging_ai',enabled=true,activated_at=coalesce(activated_at,clock_timestamp()),revoked_at=null,capabilities=array['CONTROL']::text[] where worker_principal_id=:'principal';
update private.happy_worker_tenant_grants set enabled=true,capabilities=array['CONTROL']::text[] where worker_principal_id=:'principal' and organization_id=:'org' and workspace_id=:'workspace' and user_id=:'user';
update public.happy_tenant_records set data=jsonb_set(data,'{status}','"RUNNING"'::jsonb,false),version=version+1,updated_at=clock_timestamp()
 where organization_id=:'org' and workspace_id=:'workspace' and user_id=:'user' and entity_type='MISSION' and record_id=:'mission';
update public.happy_tenant_records set data=jsonb_set(data,'{status}','"RUNNING"'::jsonb,false),version=version+1,updated_at=clock_timestamp()
 where organization_id=:'org' and workspace_id=:'workspace' and user_id=:'user' and entity_type='TASK' and record_id=:'task';
update private.execution_requests set status='READY',approval_status='APPROVED',requires_approval=true,
 required_approval_role='FOUNDER',risk='HIGH',
 idempotency_key=(select idempotency_key from public.happy_execution_dispatch_outbox where outbox_id=:'outbox'),
 decided_at=coalesce(decided_at,clock_timestamp()) where request_id=:'request';
update public.happy_mission_task_leases set expires_at=clock_timestamp()+interval '1 second'
 where organization_id=:'org' and workspace_id=:'workspace' and user_id=:'user'
 and mission_id=:'mission' and task_id=:'task' and lease_id=(select lease_id from public.happy_execution_dispatch_outbox where outbox_id=:'outbox');
insert into private.happy_dispatch_attempts(organization_id,workspace_id,user_id,outbox_id,attempt_id,epoch,claim_token,owner_id,expires_at)
values (:'org',:'workspace',:'user',:'outbox',gen_random_uuid(),1,gen_random_uuid(),'original-worker-instance',clock_timestamp()-interval '1 minute');
SQL
sleep 2

issue() {
 psql "$worker_url" -XAt -F '|' -c "select recovery_status,coalesce(recovery_capability,'') from private.happy_worker_recover_dispatch_attempt('$principal','$org','$workspace','$user','$outbox',5000)" >"$1"
}
set +e
issue "$tmp/i1" & p1=$!; issue "$tmp/i2" & p2=$!; wait "$p1"; e1=$?; wait "$p2"; e2=$?
set -e
[[ "$e1" == 0 && "$e2" == 0 ]] || { echo "Recovery issuance failed" >&2; exit 1; }
IFS='|' read -r s1 t1 <<< "$(cat "$tmp/i1")"
IFS='|' read -r s2 t2 <<< "$(cat "$tmp/i2")"
if [[ "$s1" == RECOVERED && "$s2" == BUSY ]]; then token1="$t1"; elif [[ "$s2" == RECOVERED && "$s1" == BUSY ]]; then token1="$t2"; else echo "Expected one recovery winner (A=$s1 B=$s2)" >&2; exit 1; fi
[[ "$token1" =~ ^[0-9a-f]{64}$ ]] || { echo "Invalid capability token" >&2; exit 1; }

expired_token="$(printf 'b%.0s' {1..64})"
local_sql -v org="$org" -v workspace="$workspace" -v user="$user" -v outbox="$outbox" \
  -v principal="$principal" -v token="$token1" -v expired="$expired_token" <<'SQL'
update private.happy_dispatch_recovery_capabilities set revoked_at=clock_timestamp(),updated_at=clock_timestamp()
 where capability_digest=extensions.digest(convert_to(:'token','UTF8'),'sha256');
with n as(select clock_timestamp() as ts),
s as(select * from private.happy_dispatch_attempt_epochs where organization_id=:'org' and workspace_id=:'workspace' and user_id=:'user' and outbox_id=:'outbox' and epoch=1),
t as(select * from private.happy_dispatch_attempt_epochs where organization_id=:'org' and workspace_id=:'workspace' and user_id=:'user' and outbox_id=:'outbox' and epoch=2)
insert into private.happy_dispatch_recovery_capabilities(
 capability_id,capability_digest,organization_id,workspace_id,user_id,worker_principal_id,
 mission_id,task_id,outbox_id,execution_request_id,attempt_id,epoch,claim_token,owner_id,
 original_lease_id,original_fencing_token,issued_at,expires_at,
 recovered_attempt_id,recovered_epoch,recovered_claim_token,recovered_owner_id)
select gen_random_uuid(),extensions.digest(convert_to(:'expired','UTF8'),'sha256'),
 s.organization_id,s.workspace_id,s.user_id,:'principal',s.mission_id,s.task_id,s.outbox_id,s.execution_request_id,
 s.attempt_id,s.epoch,s.claim_token,s.owner_id,s.original_lease_id,s.original_fencing_token,
 n.ts-interval '10 minutes',n.ts-interval '5 minutes',t.attempt_id,t.epoch,t.claim_token,t.owner_id
from s cross join t cross join n;
SQL
revoked_start_status="$(worker_sql -Atc "select intent_status from private.happy_worker_mark_recovered_provider_start_intent('$principal','$org','$workspace','$user','$outbox','$token1','model-b-test-provider')")"
[[ "$revoked_start_status" == "DENIED" ]] || { echo "Revoked capability was not denied: $revoked_start_status" >&2; exit 1; }
expired_status="$(worker_sql -Atc "select intent_status from private.happy_worker_mark_recovered_provider_start_intent('$principal','$org','$workspace','$user','$outbox','$expired_token','model-b-test-provider')")"
[[ "$expired_status" == EXPIRED ]] || { echo "Expired capability accepted: $expired_status" >&2; exit 1; }

sleep 6
set +e
issue "$tmp/i3" & p3=$!; issue "$tmp/i4" & p4=$!; wait "$p3"; e3=$?; wait "$p4"; e4=$?
set -e
[[ "$e3" == 0 && "$e4" == 0 ]] || { echo "Recovery takeover failed" >&2; exit 1; }
IFS='|' read -r s3 t3 <<< "$(cat "$tmp/i3")"
IFS='|' read -r s4 t4 <<< "$(cat "$tmp/i4")"
if [[ "$s3" == RECOVERED && "$s4" == BUSY ]]; then token="$t3"; elif [[ "$s4" == RECOVERED && "$s3" == BUSY ]]; then token="$t4"; else echo "Expected one takeover winner (C=$s3 D=$s4)" >&2; exit 1; fi
[[ "$token" =~ ^[0-9a-f]{64}$ ]] || { echo "Invalid second capability" >&2; exit 1; }
revoked="$(local_sql -At -c "select (revoked_at is not null)::text from private.happy_dispatch_recovery_capabilities where capability_digest=extensions.digest(convert_to('$expired_token','UTF8'),'sha256')")"
[[ "$revoked" == true ]] || { echo "Expired capability not revoked" >&2; exit 1; }

# A valid database LOGIN cannot borrow another principal or cross its exact
# organization/workspace/user grant boundary, even with a live capability.
set +e
worker_sql -c "select intent_status from private.happy_worker_mark_recovered_provider_start_intent('44444444-4444-4444-8444-444444444444','$org','$workspace','$user','$outbox','$token','model-b-test-provider')" >"$tmp/wrong-principal.out" 2>"$tmp/wrong-principal.err"
wrong_principal_exit=$?
worker_sql -c "select intent_status from private.happy_worker_mark_recovered_provider_start_intent('$principal','$org','$workspace','55555555-5555-4555-8555-555555555555','$outbox','$token','model-b-test-provider')" >"$tmp/wrong-tenant.out" 2>"$tmp/wrong-tenant.err"
wrong_tenant_exit=$?
set -e
[[ "$wrong_principal_exit" -ne 0 ]] || { echo "Wrong worker principal was accepted" >&2; exit 1; }
[[ "$wrong_tenant_exit" -ne 0 ]] || { echo "Cross-user tenant scope was accepted" >&2; exit 1; }

mark_start() {
 psql "$worker_url" -XAt -c "select intent_status from private.happy_worker_mark_recovered_provider_start_intent('$principal','$org','$workspace','$user','$outbox','$token','model-b-test-provider')" >"$1"
}
set +e
mark_start "$tmp/s1" & p5=$!; mark_start "$tmp/s2" & p6=$!; wait "$p5"; e5=$?; wait "$p6"; e6=$?
set -e
[[ "$e5" == 0 && "$e6" == 0 ]] || { echo "Start intent RPC failed" >&2; exit 1; }
s1="$(cat "$tmp/s1")"; s2="$(cat "$tmp/s2")"
if ! { [[ "$s1" == COMMITTED && "$s2" == ALREADY_COMMITTED ]] || [[ "$s2" == COMMITTED && "$s1" == ALREADY_COMMITTED ]]; }; then
 echo "Start barrier not single-winner (A=$s1 B=$s2)" >&2; exit 1
fi
heartbeat="$(worker_sql -Atc "select heartbeat_status from private.happy_worker_heartbeat_recovered_dispatch_attempt('$principal','$org','$workspace','$user','$outbox','$token',5000)")"
[[ "$heartbeat" == RECORDED ]] || { echo "Recovered heartbeat failed: $heartbeat" >&2; exit 1; }

local_sql <<'SQL'
create or replace function public.happy_test_model_b_force_rollback()
returns trigger language plpgsql set search_path=pg_catalog as $rollback$
begin
 if new.entity_type='MISSION' and new.record_id=current_setting('happy.model_b.rollback_mission',true) then
  raise exception 'MODEL_B_FORCED_ATOMIC_ROLLBACK';
 end if;
 return new;
end;
$rollback$;
drop trigger if exists happy_test_model_b_force_rollback on public.happy_tenant_records;
create trigger happy_test_model_b_force_rollback before update on public.happy_tenant_records
for each row execute function public.happy_test_model_b_force_rollback();
SQL
outcome_sql="select (private.happy_worker_record_recovered_dispatch_outcome('$principal','$org','$workspace','$user','$outbox','$token','ACKNOWLEDGED','{\"provider\":\"model-b-test-provider\",\"providerRequestId\":\"model-b-test-request\"}'::jsonb)).status"
set +e
{ printf "select set_config('happy.model_b.rollback_mission','%s',false);\n" "$mission"; printf "%s;\n" "$outcome_sql"; } |
 psql "$worker_url" -X -v ON_ERROR_STOP=1 >"$tmp/rollback.out" 2>"$tmp/rollback.err"
rollback_exit=$?
set -e
if [[ "$rollback_exit" == 0 ]] || ! grep -q MODEL_B_FORCED_ATOMIC_ROLLBACK "$tmp/rollback.err"; then
 echo "Atomic rollback injection did not fail at final mission write" >&2; cat "$tmp/rollback.err" >&2; exit 1
fi
rollback_state="$(local_sql -At -F '|' -v org="$org" -v workspace="$workspace" -v user="$user" -v outbox="$outbox" -v mission="$mission" -v task="$task" -v request="$request" <<'SQL'
select a.outcome_status,o.status,t.data->>'status',r.status,m.data->>'status'
from private.happy_dispatch_attempts a
join public.happy_execution_dispatch_outbox o using(organization_id,workspace_id,user_id,outbox_id)
join public.happy_tenant_records t on t.organization_id=a.organization_id and t.workspace_id=a.workspace_id and t.user_id=a.user_id and t.entity_type='TASK' and t.record_id=:'task'
join private.execution_requests r on r.request_id=:'request'
join public.happy_tenant_records m on m.organization_id=a.organization_id and m.workspace_id=a.workspace_id and m.user_id=a.user_id and m.entity_type='MISSION' and m.record_id=:'mission'
where a.organization_id=:'org' and a.workspace_id=:'workspace' and a.user_id=:'user' and a.outbox_id=:'outbox';
SQL
)"
[[ "$rollback_state" == "|DISPATCHED|RUNNING|READY|RUNNING" ]] || { echo "Outcome rollback leaked writes: $rollback_state" >&2; exit 1; }
local_sql <<'SQL'
drop trigger if exists happy_test_model_b_force_rollback on public.happy_tenant_records;
drop function if exists public.happy_test_model_b_force_rollback();
SQL

set +e
worker_sql -c "$outcome_sql" >"$tmp/o1" 2>"$tmp/e1" & p7=$!
worker_sql -c "$outcome_sql" >"$tmp/o2" 2>"$tmp/e2" & p8=$!
wait "$p7"; e7=$?; wait "$p8"; e8=$?
set -e
if ! { [[ "$e7" == 0 && "$e8" != 0 ]] || [[ "$e7" != 0 && "$e8" == 0 ]]; }; then
 echo "Concurrent outcomes must have exactly one winner" >&2; cat "$tmp/e1" "$tmp/e2" >&2; exit 1
fi

final_state="$(local_sql -At -F '|' -v org="$org" -v workspace="$workspace" -v user="$user" -v outbox="$outbox" \
 -v mission="$mission" -v task="$task" -v request="$request" -v lease="$lease" \
 -v owner="$original_owner" -v fence="$fence" -v token1="$token1" \
 -v expired="$expired_token" -v token="$token" <<'SQL'
select a.epoch,a.outcome_status,o.status,t.data->>'status',r.status,m.data->>'status',
 (l.expires_at<clock_timestamp())::text,(l.owner_id=:'owner')::text,(l.fencing_token=:'fence'::bigint)::text,
 (select count(*) from private.happy_dispatch_attempt_epochs e where e.organization_id=a.organization_id and e.workspace_id=a.workspace_id and e.user_id=a.user_id and e.outbox_id=a.outbox_id),
 (select revoked_at is not null from private.happy_dispatch_recovery_capabilities where capability_digest=extensions.digest(convert_to(:'token1','UTF8'),'sha256'))::text,
 (select revoked_at is not null from private.happy_dispatch_recovery_capabilities where capability_digest=extensions.digest(convert_to(:'expired','UTF8'),'sha256'))::text,
 (select consumed_at is not null from private.happy_dispatch_recovery_capabilities where capability_digest=extensions.digest(convert_to(:'token','UTF8'),'sha256'))::text
from private.happy_dispatch_attempts a
join public.happy_execution_dispatch_outbox o using(organization_id,workspace_id,user_id,outbox_id)
join public.happy_tenant_records t on t.organization_id=a.organization_id and t.workspace_id=a.workspace_id and t.user_id=a.user_id and t.entity_type='TASK' and t.record_id=:'task'
join private.execution_requests r on r.request_id=:'request'
join public.happy_tenant_records m on m.organization_id=a.organization_id and m.workspace_id=a.workspace_id and m.user_id=a.user_id and m.entity_type='MISSION' and m.record_id=:'mission'
join public.happy_mission_task_leases l on l.organization_id=a.organization_id and l.workspace_id=a.workspace_id and l.user_id=a.user_id and l.mission_id=:'mission' and l.task_id=:'task' and l.lease_id=:'lease'
where a.organization_id=:'org' and a.workspace_id=:'workspace' and a.user_id=:'user' and a.outbox_id=:'outbox';
SQL
)"
[[ "$final_state" == "3|ACKNOWLEDGED|ACKNOWLEDGED|VERIFYING|RUNNING|VERIFYING|true|true|true|3|true|true|true" ]] || {
 echo "Recovered outcome final state/capability/lease assertions failed: $final_state" >&2; exit 1;
}

# Consume and revoke are irreversible one-way capability transitions.
set +e
local_sql -c "update private.happy_dispatch_recovery_capabilities set revoked_at=null where capability_digest=extensions.digest(convert_to('$token1','UTF8'),'sha256')" >"$tmp/unrevoke.out" 2>"$tmp/unrevoke.err"
unrevoke_exit=$?
local_sql -c "update private.happy_dispatch_recovery_capabilities set consumed_at=null where capability_digest=extensions.digest(convert_to('$token','UTF8'),'sha256')" >"$tmp/unconsume.out" 2>"$tmp/unconsume.err"
unconsume_exit=$?
set -e
[[ "$unrevoke_exit" -ne 0 && "$unconsume_exit" -ne 0 ]] || {
 echo "Recovery capability consume/revoke transition was reversible." >&2; exit 1;
}
echo "PASS: two-session recovery issuance/takeover and provider-start barrier serialize to one winner."
echo "PASS: expired capability is rejected/revoked; recovered-only heartbeat and atomic outcome work."
echo "PASS: forced final-write rollback leaves no partial state; concurrent outcomes have one winner."
echo "PASS: original task lease remains expired and unchanged; three immutable attempt epochs persist."