# Current operator status — 2026-12-10 (supersedes older pre-authorization notes below)

**Status: staging worker prepared but NOT activated.** The founder explicitly authorized isolated staging provisioning on 2026-12-08. That authorization does not extend to production, broad network egress, or recurring-cost resources above the ₹1,000/month ceiling. Therefore the older generic authorization paragraph below is historical; the staging-only authorization is already on record.

## Current verified checkpoints

- Source branch `agent/happy-multi-provider-ai-20261208`; latest source commit at the code/image verification point: `eb18b82cc51448ee79326212c72b19ab1003589b`. Evidence-document updates follow that source commit and do not change application code.
- HAPPY CI run #138 (`48583843909`) passed lint, TypeScript, security/contract tests, and production build.
- Worker image workflow #18 (`48583843669`) passed and published immutable ECR image tag `eb18b82cc51448ee79326212c72b19ab1003589b`, digest `sha256:3cca4d4708be976c4e0099be4533ae4dd678a2046df4f82e89c9d6b77a33f27`. Image publication is not ECS deployment.
- Hosted Supabase staging migration ledger has 33 entries; migration `protect_system_records_from_generic_mutation_0030` is recorded as applied. Its two generic update/delete RPCs were read back: owner `happy_tenant_scope_rpc_owner`, SECURITY DEFINER, fixed `search_path=pg_catalog`, authenticated EXECUTE only (not anon/service_role), and reserved system-record types rejected.
- Latest read-only row counts: organizations 0; workspaces 0; organization memberships 0; workspace memberships 0; worker principal registry 0; worker tenant grants 0; dedicated `happy_worker_dispatch` LOGIN roles 0.
- A real founder-authenticated session and canonical tenant onboarding are still absent. Do not synthesize a tenant or run bootstrap under an administrator identity.
- Fresh read-only AWS inventory on 2026-12-10 (account `388439401318`, region `ap-southeast-2`) confirmed ECS cluster `happy-staging-worker` is ACTIVE with 0 running tasks, 0 pending tasks, and 0 active services; `ListServices` returned 0 services; `ListTaskDefinitions` returned 0 active task definitions; Secrets Manager returned 0 secrets. This audit did not mutate AWS resources. The earlier security-group and task-role details remain historical evidence and must be rechecked before activation.
- Resend verification for `auth.hpshuddhmasale.online` is still waiting on four DNS records in Name.com. No SMTP/API secret is committed to Git or chat.

## Latest read-only security audit — 2026-12-10

Supabase project issue checks completed for security, performance, and health. The current warning set is:

- One Auth warning: leaked-password protection is disabled.
- Twelve authenticated-executable SECURITY DEFINER function warnings. The definitions were read back for all twelve. All twelve set `search_path=pg_catalog`. The reviewed functions bind tenant operations to `private.happy_current_authenticated_user_id()` and active tenant scope; execution-request creation persists `WAITING_APPROVAL` with HIGH risk and FOUNDER approval required; approval rejects self-approval and checks active requester/approver memberships and founder role; first-tenant bootstrap derives identity from the authenticated session and refuses revoked/incomplete existing memberships; generic tenant CRUD rejects reserved VERIFICATION, VERIFICATION_REQUEST, EVIDENCE, APPROVAL, and AUDIT_EVENT entity types. This review is not a substitute for hosted authenticated-JWT negative/positive tests.
- Five multiple-permissive-policy performance warnings on three worker tables. Read-only `pg_policies` inspection confirmed that these are intentional capability-separated CONTROL/VERIFY policy pairs:
  - `private.happy_execution_invocations`: CONTROL and VERIFY SELECT; CONTROL update plus CONTROL/VERIFY update-lock policies.
  - `public.happy_execution_dispatch_outbox`: CONTROL and VERIFY SELECT; CONTROL update plus VERIFY reconciliation lock.
  - `public.happy_tenant_records`: CONTROL and VERIFY SELECT restricted to MISSION/TASK rows.
- No policies or grants were changed. The warnings are not treated as permission to weaken RLS or collapse capability boundaries. Any future policy consolidation requires equivalent-behavior tests first.

The issue check returned complete security, performance, and health categories; no critical findings were returned at the requested warning threshold. The known warning set above remains open. The Supabase docs links for the relevant checks are:
- https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection
- https://supabase.com/docs/guides/database/database-linter?lint=0029_authenticated_security_definer_function_executable
- https://supabase.com/docs/guides/database/database-linter?lint=0006_multiple_permissive_policies

## Current Resend domain verification

The connected Resend account was checked live. Both `auth.hpshuddhmasale.online` and `auth.hppvtltd.com` currently report verification status `failed`. For `auth.hpshuddhmasale.online`, DKIM TXT, SPF MX, and SPF TXT records report failed; the `rsend.auth` CNAME reports `not_started`. The required four DNS records were previously supplied for publication in Name.com. No API key was created, no SMTP configuration was changed, and no test email was sent. Do not create duplicate DNS records or change nameservers/root MX records.

## Remaining hard gates

1. Publish the four previously supplied Name.com DNS records and verify the Resend domain.
2. Complete real founder sign-in and staging tenant onboarding.
3. Provision the dedicated PostgreSQL LOGIN, worker principal, and exact tenant grants only after the tenant exists; verify actual connection `session_user` and `current_user`.
4. Securely provision required secrets and least-privilege task role permissions.
5. Design and verify destination-restricted database/provider connectivity within the ₹1,000/month ceiling; no NAT Gateway or unrestricted egress.
6. Pass hosted tenant-isolation, approval, lease-fencing, crash-recovery, idempotency, reconciliation, and shutdown tests before ECS activation.
7. Enable leaked-password protection after confirming the intended staging Auth password policy; do not revoke the twelve authenticated SECURITY DEFINER function grants without a per-function API contract review.

**Production remains untouched. Do not start ECS until every gate above has evidence.**

---

# Isolated staging activation runbook — HAPPY worker

**Status: prepared, not activated.** This runbook is an operator procedure. No hosted Supabase project, AWS account, worker login, secret, or production resource is changed by this document.

## Historical generic authorization template — superseded

The exact staging-only authorization was already supplied by the founder on 2026-12-08. That authorization is not a request for the founder to repeat approval. It does not authorize production changes or costs above the ₹1,000/month ceiling.

### Historical template (do not require again)

The recorded 2026-12-08 authorization is limited to isolated staging provisioning, hosted staging SQL/grants, and staging ECS deployment after all security gates pass. It does not authorize production changes, merging to the production branch, unrestricted network egress, or recurring AWS costs above ₹1,000/month.
