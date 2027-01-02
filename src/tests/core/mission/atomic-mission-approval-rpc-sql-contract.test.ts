import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261221_atomic_mission_approval_rpc_candidate.sql",
  "utf8",
);

assert.match(sql, /STATUS: DESIGN ONLY[\s\S]*DO NOT APPLY TO HOSTED\/SHARED\/PRODUCTION/i);
assert.match(sql, /create role happy_mission_approval_rpc_owner[\s\S]*nologin noinherit nosuperuser[\s\S]*nobypassrls/i);
assert.match(sql, /create or replace function public\.decide_authenticated_mission_approval/i);
assert.match(sql, /create or replace function public\.list_authenticated_mission_approvals/i);
assert.match(sql, /MISSION_APPROVAL_GRAPH_INCOMPLETE/i);
assert.match(sql, /grant execute on function public\.list_authenticated_mission_approvals[\s\S]*to authenticated/i);
assert.match(sql, /revoke all on function public\.list_authenticated_mission_approvals[\s\S]*from public,anon,authenticated,service_role/i);
assert.match(sql, /om\.status='ACTIVE' and wm\.status='ACTIVE'/i);
assert.match(sql, /user_id<>v_actor/i);
assert.match(sql, /private\.happy_current_authenticated_user_id\(\)/i);
assert.match(sql, /p_decision is null/i);
assert.match(sql, /p_decision not in \('APPROVED','REJECTED'\)/i);
assert.match(sql, /p_expected_mission_version is null/i);
assert.match(sql, /MISSION_APPROVAL_VERSION_CONFLICT/i);
assert.match(sql, /MISSION_APPROVAL_NOT_AUTHORIZED/i);
assert.match(sql, /requester_user_id<>approver_user_id/i);
assert.match(sql, /v_requester=v_approver/i);
assert.match(sql, /v_approver_org_role is distinct from 'FOUNDER'/i);
assert.match(sql, /v_approver_workspace_role in \('FOUNDER','ADMIN','OWNER'\)/i);
assert.match(sql, /v_requester_org_active/i);
assert.match(sql, /v_requester_workspace_active/i);
assert.match(sql, /for update/i);
assert.match(sql, /for share/i);
assert.match(sql, /order by user_id/i);
assert.match(sql, /order by record_id/i);
assert.match(sql, /MISSION_TASK_GRAPH_INCOMPLETE/i);
assert.match(sql, /MISSION_TASK_GRAPH_NOT_PENDING/i);
assert.match(sql, /data->>'status' is distinct from 'WAITING_APPROVAL'/i);
assert.match(sql, /when 'APPROVED' then 'READY'[\s\S]*when 'REJECTED' then 'CANCELLED'/i);
assert.match(sql, /if p_decision='REJECTED' then[\s\S]*"CANCELLED"[\s\S]*data->>'status'='PENDING'/i);
assert.match(sql, /version=version\+1/i);
assert.match(sql, /mission_version_after=mission_version_before\+1/i);
assert.match(sql, /create table if not exists private\.mission_approval_events/i);
assert.match(sql, /before update or delete on private\.mission_approval_events/i);
assert.match(sql, /MISSION_APPROVAL_EVIDENCE_IS_APPEND_ONLY/i);
assert.match(sql, /approver_user_id=private\.happy_current_authenticated_user_id\(\)/i);
assert.match(sql, /mission_version_after/i);
assert.match(sql, /create policy happy_tenant_records_mission_approval_select/i);
assert.match(sql, /create policy happy_tenant_records_mission_approval_mission_update/i);
assert.match(sql, /create policy happy_tenant_records_mission_approval_task_update/i);
assert.match(sql, /with check \([\s\S]*data->>'status' in \('READY','CANCELLED'\)/i);
assert.match(sql, /revoke all on function public\.decide_authenticated_mission_approval[\s\S]*from public,anon,authenticated,service_role/i);
assert.match(sql, /grant execute on function public\.decide_authenticated_mission_approval[\s\S]*to authenticated/i);
assert.match(sql, /has_function_privilege\([\s\S]*'service_role',[\s\S]*'EXECUTE'/i);
assert.match(sql, /has_table_privilege\('happy_mission_approval_rpc_owner'[\s\S]*'DELETE'/i);
assert.match(sql, /has_column_privilege\('happy_mission_approval_rpc_owner'[\s\S]*'organization_id','UPDATE'/i);
assert.match(sql, /member\.rolname like 'happy_worker_%'/i);

console.log("Atomic mission approval RPC SQL + founder ACL contract: PASS");
