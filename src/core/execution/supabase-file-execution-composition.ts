import { NamedExecutorFileMutationAuthorizer } from "../approval/named-executor-file-mutation-authorizer";
import type { ExecutionRequest } from "./types";
import { FileExecutionAdapter, type FileReadAuthorizer } from "./file-execution-adapter";
import {
  NotConnectedTenantWorkspaceProvisioner,
  resolveTenantWorkspaceExecutor,
  type TenantWorkspaceProvisioner,
} from "./tenant-workspace-provisioner";
import type { WorkspaceFileExecutor } from "./workspace-code-executor";
import {
  resolveCanonicalTenantContext,
  type CanonicalTenantContext,
} from "../tenant/canonical-tenant-context";
import {
  SupabaseAuthenticatedNamedExecutorGrantLookupStore,
  SupabaseCanonicalTenantMembershipStore,
  SupabaseTransactionalNamedExecutorGrantStore,
  type SupabaseApproverMembershipRpcClient,
  type SupabaseExecutionRequestRpcClient,
  type SupabaseNamedExecutorGrantLookupRpcClient,
  type SupabaseTenantContextRpcClient,
  type VerifiedExecutorUserScopedRpcClient,
} from "../tenant/supabase-private-tenant-stores";
import {
  SupabaseDurableExecutionRequestStore,
  SupabaseMembershipApprovalRoleAuthorizer,
  SupabaseNamedExecutorContextProvider,
  SupabasePersistedApproverMembershipProvider,
  type VerifiedServerIdentityProvider,
} from "../tenant/supabase-named-executor-context-provider";
import {
  SupabaseVerifiedServerIdentityProvider,
  type SupabaseServerAuthClient,
} from "../tenant/supabase-verified-server-identity-provider";

/**
 * Explicit policy mirrored by the PostgreSQL consume RPC:
 * organization role grants approval authority; workspace role only proves
 * active workspace membership and never elevates an approver's authority.
 */
export const HAPPY_FILE_APPROVAL_ROLE_POLICY = (
  organizationRole: string,
  _workspaceRole: string,
  requiredRole: "FOUNDER" | "ADMIN",
): boolean => requiredRole === "FOUNDER"
  ? organizationRole === "FOUNDER"
  : organizationRole === "FOUNDER" || organizationRole === "ADMIN";

/**
 * The same request-scoped, user-JWT Supabase client is used for identity,
 * tenant resolution, grant lookup, approver evidence, and atomic consumption.
 * Do not pass a service-role client or cache this client between requests.
 */
export type RequestScopedFileExecutionClient =
  SupabaseServerAuthClient &
  SupabaseTenantContextRpcClient &
  SupabaseExecutionRequestRpcClient &
  SupabaseApproverMembershipRpcClient &
  SupabaseNamedExecutorGrantLookupRpcClient &
  VerifiedExecutorUserScopedRpcClient;

export type FileExecutionCompositionResult =
  | {
      status: "READY";
      adapter: FileExecutionAdapter;
      tenant: CanonicalTenantContext;
    }
  | {
      status: "NOT_YET_CONNECTED" | "BLOCKED";
      adapter: FileExecutionAdapter;
      reason: string;
    };

function unavailable(reason: string, status: "NOT_YET_CONNECTED" | "BLOCKED" = "NOT_YET_CONNECTED"): FileExecutionCompositionResult {
  return { status, adapter: new FileExecutionAdapter(), reason };
}

/**
 * Builds FILE execution dependencies for one authenticated server request.
 *
 * This factory does not create a storage provider, expose a route, or grant
 * FILE READ access. Without an explicitly supplied tenant-isolated persistent
 * workspace provisioner it returns NOT_YET_CONNECTED. READ remains denied
 * because no scoped FileReadAuthorizer is composed here.
 */
export async function createRequestScopedSupabaseFileExecutionAdapter(
  client: RequestScopedFileExecutionClient,
  request: ExecutionRequest,
  options: {
    workspaceProvisioner?: TenantWorkspaceProvisioner;
    /** Trusted server-owned path-scoped policy; never derive this from request input. */
    readAuthorizer?: FileReadAuthorizer;
  } = {},
): Promise<FileExecutionCompositionResult> {
  if (!client || !request || request.capability !== "FILE") {
    return unavailable("A FILE request and request-scoped Supabase client are required.", "BLOCKED");
  }

  const identities: VerifiedServerIdentityProvider =
    new SupabaseVerifiedServerIdentityProvider(client);
  const identity = await identities.getVerifiedIdentity();
  if (!identity) return unavailable("Supabase could not verify the current request identity.", "BLOCKED");

  const memberships = new SupabaseCanonicalTenantMembershipStore(
    client as unknown as SupabaseTenantContextRpcClient,
  );
  const requests = new SupabaseDurableExecutionRequestStore(
    client as unknown as SupabaseExecutionRequestRpcClient,
  );
  const contexts = new SupabaseNamedExecutorContextProvider(
    identities,
    requests,
    memberships,
  );

  // This checks the persisted request envelope against every execution field
  // and proves the current JWT subject is the named executor before storage
  // provisioning or approval-grant lookup can occur.
  const verifiedRequestContext = await contexts.getContext(request);
  if (!verifiedRequestContext || verifiedRequestContext.executor.userId !== identity.userId) {
    return unavailable("The durable execution request does not match the verified executor session.", "BLOCKED");
  }

  const tenant = await resolveCanonicalTenantContext(
    identity,
    {
      organizationId: verifiedRequestContext.organizationId,
      workspaceId: verifiedRequestContext.workspaceId,
    },
    memberships,
  );
  if (!tenant) return unavailable("Canonical organization/workspace membership could not be verified.", "BLOCKED");

  // READ is admitted only when the caller supplies a trusted server-owned,
  // path-scoped policy. It is never inferred from targetReference or caller
  // approval booleans, and it never enters the mutation-grant lifecycle.
  if (request.action === "READ" && !options.readAuthorizer) {
    return unavailable("FILE READ is not connected: a server-verified path-scoped read authorizer is required.");
  }

  const provisioner = options.workspaceProvisioner ?? new NotConnectedTenantWorkspaceProvisioner();
  if (!options.workspaceProvisioner) {
    return unavailable("A durable tenant-isolated workspace storage provider is not configured.");
  }

  // Provision lazily, only after FileExecutionAdapter has validated the
  // operation and the mutation authorizer has verified the exact grant plus
  // approver authority, but before its atomic one-shot grant consumption.
  // This prevents unauthorised requests from allocating or mounting tenant
  // storage, while a provider outage does not burn an otherwise valid grant.
  let provisionedWorkspaceExecutor: WorkspaceFileExecutor | null = null;
  const authorizedWorkspaceExecutor: WorkspaceFileExecutor = {
    async executeOperation(operation) {
      let executor = provisionedWorkspaceExecutor;
      // READ is authorized by its independent path-scoped authorizer in
      // FileExecutionAdapter, so it does not enter the mutation-grant
      // preparation callback. Provision only after that authorization passed.
      if (!executor && operation.action === "READ") {
        const workspace = await resolveTenantWorkspaceExecutor(tenant, provisioner);
        if (workspace.status !== "AVAILABLE") {
          throw new Error("TENANT_WORKSPACE_NOT_PREPARED");
        }
        executor = workspace.executor;
      }
      if (!executor) {
        throw new Error("TENANT_WORKSPACE_NOT_PREPARED");
      }
      // The one-shot grant has been consumed before a mutation reaches this
      // method. READ has already passed its separate scoped authorizer. Release
      // the temporary mount after the single authorized operation, including
      // executor errors; the provider must preserve durable tenant data.
      provisionedWorkspaceExecutor = null;
      try {
        return await executor.executeOperation(operation);
      } finally {
        try {
          await provisioner.release(tenant);
        } catch {
          // The provider's bounded lease TTL is the fallback.
        }
      }
    },
  };

  const grantLookup = new SupabaseAuthenticatedNamedExecutorGrantLookupStore(
    client as unknown as SupabaseNamedExecutorGrantLookupRpcClient,
  );
  const grants = new SupabaseTransactionalNamedExecutorGrantStore(
    grantLookup,
    client as unknown as VerifiedExecutorUserScopedRpcClient,
  );
  const approvers = new SupabasePersistedApproverMembershipProvider(
    client as unknown as SupabaseApproverMembershipRpcClient,
  );
  const roles = new SupabaseMembershipApprovalRoleAuthorizer(
    memberships,
    HAPPY_FILE_APPROVAL_ROLE_POLICY,
  );
  const authorizer = new NamedExecutorFileMutationAuthorizer(
    contexts,
    grants,
    approvers,
    roles,
    () => new Date(),
    async () => {
      const workspace = await resolveTenantWorkspaceExecutor(tenant, provisioner);
      if (workspace.status !== "AVAILABLE") return false;
      provisionedWorkspaceExecutor = workspace.executor;
      return true;
    },
    async () => {
      // A competing consume or concurrent revocation can win after preparation.
      // Release only the temporary provider lease/mount; durable tenant data stays intact.
      provisionedWorkspaceExecutor = null;
      await provisioner.release(tenant);
    },
  );

  // READ is intentionally not authorized by this mutation-grant composition.
  // A separate path-scoped read policy must be supplied before READ is exposed.
  return {
    status: "READY",
    adapter: new FileExecutionAdapter(authorizedWorkspaceExecutor, authorizer, options.readAuthorizer),
    tenant,
  };
}

