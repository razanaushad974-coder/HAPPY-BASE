# HAPPY AI

**HAPPY** is being developed as one unified intelligent system: one identity, one command engine, one memory model, one mission engine, and one verification/audit model. Product capabilities are modules of HAPPY—not disconnected assistant identities.

> **Current status: PARTIAL — NOT PRODUCTION READY.** The repository contains substantial domain, security, persistence, orchestration, and worker foundations with automated tests. Hosted staging activation, complete end-user product surfaces, and production operations are not yet verified. A passing build or preview is not a production-readiness certification.

## Product principles

- One HAPPY identity and intelligence across capabilities.
- Understand → Plan → Execute → Verify → Remember → Improve.
- Command → Plan → Execute → Verify → Persist.
- Tenant isolation, least privilege, approval gates, and fail-closed authorization.
- Evidence-backed status: never report an operation as successful without verification.
- Durable state and recovery are required for important work.
- User-controlled approval for sensitive actions and production changes.

## Repository map

| Area | Responsibility |
|---|---|
| `src/config/happy.ts` | Canonical HAPPY identity and product principles |
| `src/core/command` | Command parsing, intent and contextual resolution |
| `src/core/mission` | Mission/task graph, orchestration, worker runtime and recovery |
| `src/core/tenant` | Tenant scope, identity and persistence boundaries |
| `src/core/verification` | Verification requests, evidence and trusted attestations |
| `src/core/execution` | Capability adapters and execution authorization |
| `src/app` | Next.js application routes and user-facing surfaces |
| `supabase` | Database migrations and explicitly marked design candidates |
| `docs` | Architecture, security reviews and operational runbooks |

The directory layout may evolve; use the code and tests on the target branch as the source of truth.

## Local development

Requirements: Node.js compatible with the repository's Next.js version and npm.

```bash
npm ci
npm run dev
```

Open http://localhost:3000.

Available scripts:

```bash
npm run dev           # Start the Next.js development server
npm run build         # Create a production build
npm run start         # Serve a previously created production build
npm run lint          # Run ESLint
npm run test:security # Run the repository's security and integration test sequence
```

The CI workflow also runs TypeScript checks and focused command, tenant persistence, PostgreSQL, worker, orchestration, lint, dependency-audit, and build validations. Use the workflow on the exact commit being evaluated; results from an earlier SHA do not validate a later change.

## Security and data boundaries

- Never trust user-supplied organization, workspace, approver, executor, or worker identity as proof of authorization.
- Resolve canonical tenant scope from verified server identity and active membership.
- Keep privileged database credentials in a protected secret manager; never commit or paste them into issues, logs, or source.
- Use dedicated non-superuser worker principals and verify the actual PostgreSQL `session_user` through the same pooler/network path used by the worker.
- Keep SQL under `supabase/drafts/` as design-only until reviewed and explicitly approved. A draft is not an applied migration.
- Do not use production credentials or production data for staging tests.
- Do not bypass RLS with service-role credentials to make a test pass.
- Sensitive mutations require trusted approval, exact request/resource binding, and post-action verification.

## Current integration boundaries

The following are not implied by source code or CI success and must be independently connected and verified before production use:

- Hosted Supabase schema, dedicated worker LOGIN, database grants and live RLS behavior.
- Protected staging worker database secret and trusted workload identity.
- Real external provider dispatch and idempotent reconciliation.
- Fully connected Founder Dashboard, Workspace OS and Business OS backed by authenticated tenant APIs.
- Production semantic verification, observability, backup/restore, rollback and operational controls.

The staging activation procedure and evidence are maintained in [the Node PostgreSQL worker staging runbook](docs/security/node-postgres-worker-staging-activation.md). Do not treat its candidate SQL as a migration.

## Change and release discipline

1. Inspect the current branch and relevant implementation/tests before editing.
2. Preserve tenant isolation, RLS, approval requirements and fail-closed behavior.
3. Add regression tests for each behavior change.
4. Validate the exact resulting commit with CI and preview checks.
5. Keep pull requests unmerged until their dependencies and required evidence are reviewed.
6. Do not deploy to production, alter shared databases, or enable live provider dispatch without explicit owner approval.

## License and contributions

This repository is maintained as the HAPPY product codebase. No open-source license is declared here; do not assume the code is licensed for reuse or redistribution.
