import type { AuthenticatedApprovalActor } from "../approval/pipeline-approval-verifier";
import { NamedExecutorFileMutationAuthorizer } from "../approval/named-executor-file-mutation-authorizer";
import type { ExecutionRequest } from "./types";
import { FileExecutionAdapter } from "./file-execution-adapter";
import {
  NotConnectedTenantWorkspaceProvisioner,
  resolveTenantWorkspaceExecutor,
  type TenantWorkspaceProvisioner,
} from "./tenant-workspace-provisioner";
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

export type FileApprovalRolePolicy = (
  organizationRole: string,
  workspaceRole: string,
  requiredRole: "FOUNDER" | "ADMIN",
) => boolean;

/**
 * Explicit policy mirrored by the PostgreSQL consume RPC:
 * organization role grants approval authority; workspace role only proves
 * active workspace membership and never elevates an approver's authority.
 */
export const HAPPY_FILE_APPROVAL_ROLE_POLICY: FileApprovalRolePolicy = (
  organizationRole,
  _workspaceRole,
  requiredRole,
) => requiredRole === "FOUNDER"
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
    rolePolicy?: FileApprovalRolePolicy;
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

  const workspace = await resolveTenantWorkspaceExecutor(
    tenant,
    options.workspaceProvisioner ?? new NotConnectedTenantWorkspaceProvisioner(),
  );
  if (workspace.status !== "AVAILABLE") {
    return unavailable(workspace.reason);
  }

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
    options.rolePolicy ?? HAPPY_FILE_APPROVAL_ROLE_POLICY,
  );
  const authorizer = new NamedExecutorFileMutationAuthorizer(
    contexts,
    grants,
    approvers,
    roles,
  );

  // READ is intentionally not authorized by this mutation-grant composition.
  // A separate path-scoped read policy must be supplied before READ is exposed.
  return {
    status: "READY",
    adapter: new FileExecutionAdapter(workspace.executor, authorizer),
    tenant,
  };
}

export function isVerifiedFileExecutor(
  actor: AuthenticatedApprovalActor | null,
  tenant: CanonicalTenantContext,
): boolean {
  return !!actor &&
    actor.userId === tenant.actor.userId &&
    actor.organizationIds.includes(tenant.organizationId) &&
    actor.workspaceIds.includes(tenant.workspaceId);
}
