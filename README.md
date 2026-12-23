# HAPPY AI

HAPPY is being built as one intelligent system with a single identity, context, memory, planning and execution lifecycle.

**Product lifecycle:** Understand → Plan → Execute → Verify → Remember → Improve.

This repository is an active development project. A module being present in source code does not mean its hosted credentials, database migrations, worker infrastructure, UI integration or end-to-end acceptance have been completed. The application must fail closed when required identity, tenant, approval, persistence or worker checks are unavailable.

## Development status

- Next.js application shell and Supabase server-verified sign-in are present.
- Founder dashboard and Workspace OS foundations are present.
- Tenant-scoped persistence, mission orchestration, worker identity and recovery components have substantial source-level implementations and contract tests.
- Gemini is the original AI provider integration.
- Groq, OpenAI and Anthropic adapters are integrated into the unified AI gateway source. Configured credentials are not proof of live provider health; live smoke tests remain a separately approved staging gate.
- Hosted worker activation, live provider smoke tests, staging SQL/RPC verification and full browser-to-database end-to-end acceptance remain environment-dependent gates.

Do not infer production readiness from a passing unit or contract test. Use the deployment and verification gates in this document.

## Requirements

- Node.js 20 or newer.
- npm.
- A Supabase project for authenticated application flows.
- Credentials only for the AI providers you intend to enable.
- PostgreSQL staging access and worker infrastructure only for the separately approved worker deployment process.

## Local setup

1. Clone the repository and check out the intended development branch.
2. Install dependencies with `npm install`.
3. Copy `.env.example` to `.env.local`.
4. Fill in the Supabase public URL and publishable key.
5. Add server-side provider keys for providers you are authorized to use.
6. Start the application with `npm run dev`.

Never commit `.env.local`, provider API keys, service-role credentials, database passwords, signing keys or worker tokens.

## AI provider configuration

The gateway supports these provider identifiers:

| Provider | Server-side key | Default model |
|---|---|---|
| Gemini | `GEMINI_API_KEY` | `gemini-2.5-flash` |
| Groq | `GROQ_API_KEY` | `llama-3.3-70b-versatile` |
| OpenAI | `OPENAI_API_KEY` | `gpt-4.1-mini` |
| Anthropic | `ANTHROPIC_API_KEY` | `claude-3-7-sonnet-latest` |

Model defaults can be overridden with the corresponding `*_MODEL` variable. A request can select a provider explicitly. When omitted, the execution adapter selects the first configured provider in this order: Gemini, Groq, OpenAI, Anthropic.

The registry's `CONNECTED` status means a non-empty credential is configured; it is not a live provider health check. Live connectivity must be verified by an approved smoke test in the target environment. The adapters use server-side keys and must not be called from browser code.

## Verification commands

- `npm run lint` — lint the project.
- `npm run build` — build the Next.js application.
- `npm run test:security` — run the security and contract-test suite, including the multi-provider AI adapter tests.

Tests for the multi-provider adapters use an injected mock fetch implementation. They do not send live requests or validate real API credentials.

## Workspace durable memory

The Workspace OS includes an explicit memory panel. It supports create, search, recall, update and forget operations only after the signed-in user and active organization/workspace membership are verified.

- `AsyncPersistentMemoryService` derives user and workspace identity from its immutable tenant scope; caller-supplied identity fields cannot override it.
- `SupabaseTenantPersistenceAdapter` uses the authenticated `happy_get_tenant_record`, `happy_list_tenant_records`, `happy_create_tenant_record`, `happy_update_tenant_record`, and `happy_delete_tenant_record` RPCs.
- Updates and deletes require expected-version compare-and-swap. Conflicts return an explicit failure; they are never silently overwritten.
- The adapter refuses multi-operation transaction callbacks because independent PostgREST requests are not a shared database transaction.
- Memory is saved only when the user submits the explicit Save memory action. There is no silent conversation capture.
- The read RPC migration is `20261208210000_0027_authenticated_tenant_record_reads.sql`. It is a source candidate and has not been applied to any hosted database in this work session.

The Workspace panel's database-verification status must remain unresolved until the ordered migrations have been reviewed, applied in an approved staging environment, and tested with real Supabase user JWTs.

## Safety and release gates

1. Inspect changes and run the relevant tests on the development branch.
2. Review database migrations and grants before applying them to any hosted database.
3. Verify the authenticated user, exactly one authorized tenant scope, membership and RLS policies before tenant persistence.
4. Require explicit approval for sensitive or external mutations.
5. Verify worker identity, token audience/issuer, lease fencing, replay protection, retry and reconciliation behavior in staging.
6. Run tenant-isolation, crash-recovery and end-to-end tests against an approved staging environment.
7. Obtain explicit approval before production deployment, hosted database writes, worker activation, provider live smoke tests or infrastructure changes.

## Development pull requests

- Multi-provider gateway integration: merged PR https://github.com/razanaushad974-coder/HAPPY-BASE/pull/18
- Worker/runtime hardening: https://github.com/razanaushad974-coder/HAPPY-BASE/pull/17

These pull requests are development work, not evidence of a completed production release. Review and merge only after their CI, code review and environment-specific acceptance gates pass.
