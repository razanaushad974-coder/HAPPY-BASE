import { createClient } from "../../lib/supabase/server";
import { NamedExecutorFileMutationAuthorizer } from "../approval/named-executor-file-mutation-authorizer";
import type { FileMutationAuthorizer } from "../execution/file-execution-adapter";
import type { ApprovalMembershipRolePolicy } from "./supabase-named-executor-context-provider";
import {
  SupabaseDurableExecutionRequestStore,
  SupabaseMembershipApprovalRoleAuthorizer,
  SupabaseNamedExecutorContextProvider,
  SupabasePersistedApproverMembershipProvider,
} from "./supabase-named-executor-context-provider";
import { SupabaseVerifiedServerIdentityProvider } from "./supabase-verified-server-identity-provider";
import {
  SupabaseAuthenticatedNamedExecutorGrantLookupStore,
  SupabaseCanonicalTenantMembershipStore,
  SupabaseTransactionalNamedExecutorGrantStore,
  type SupabaseApproverMembershipRpcClient,
  type SupabaseExecutionRequestRpcClient,
  type SupabaseNamedExecutorGrantLookupRpcClient,
  type SupabaseTenantContextRpcClient,
  type VerifiedExecutorUserScopedRpcClient,
} from "./supabase-private-tenant-stores";
import type { ExecutionRequest } from "../execution/types";
import type { WorkspaceFileOperationRequest } from "../execution/workspace-code-executor";

/**
 * Explicit organization-role policy shared with the SQL candidate:
 * FOUNDER grants require FOUNDER; ADMIN grants accept FOUNDER or ADMIN.
 * Workspace membership is independently required to be ACTIVE by the RPC.
 */
export const fileMutationApprovalRolePolicy: ApprovalMembershipRolePolicy = (
  organizationRole,
  _workspaceRole,
  requiredRole,
) => requiredRole === "FOUNDER"
  ? organizationRole === "FOUNDER"
  : organizationRole === "FOUNDER" || organizationRole === "ADMIN";

type RequestScopedFileMutationClient =
  SupabaseTenantContextRpcClient &
  SupabaseExecutionRequestRpcClient &
  SupabaseNamedExecutorGrantLookupRpcClient &
  SupabaseApproverMembershipRpcClient &
  VerifiedExecutorUserScopedRpcClient & {
    auth: { getUser(): Promise<{ data?: { user?: { id?: unknown } | null } | null; error?: unknown | null }> };
  };

export interface RequestScopedSupabaseClientFactory {
  /** Must return a fresh Supabase SSR client bound to this request's cookies/JWT. */
  createForCurrentRequest(): Promise<unknown>;
}

/**
 * Request-scoped composition for named-executor FILE mutation authorization.
 *
 * Every identity, request, membership, grant-lookup, approver and consume
 * operation uses the SAME cookie/JWT-bound Supabase client. No service-role
 * client, private-table read, caller-supplied principal ID or cross-request
 * client cache is accepted. Missing SQL RPCs/configuration fail closed.
 */
export class RequestScopedSupabaseFileMutationAuthorizer implements FileMutationAuthorizer {
  constructor(
    private readonly clients: RequestScopedSupabaseClientFactory,
    private readonly rolePolicy: ApprovalMembershipRolePolicy = fileMutationApprovalRolePolicy,
  ) {}

  async authorize(
    request: ExecutionRequest,
    operation: WorkspaceFileOperationRequest,
  ): Promise<boolean> {
    try {
      const rawClient = await this.clients.createForCurrentRequest();
      if (!rawClient || typeof rawClient !== "object") return false;
      const client = rawClient as RequestScopedFileMutationClient;
      if (!client.auth || typeof client.auth.getUser !== "function" || typeof client.rpc !== "function") {
        return false;
      }

      const identities = new SupabaseVerifiedServerIdentityProvider(client);
      const memberships = new SupabaseCanonicalTenantMembershipStore(client);
      const durableRequests = new SupabaseDurableExecutionRequestStore(client);
      const grantLookup = new SupabaseAuthenticatedNamedExecutorGrantLookupStore(client);
      const grants = new SupabaseTransactionalNamedExecutorGrantStore(grantLookup, client);
      const approvers = new SupabasePersistedApproverMembershipProvider(client);
      const roles = new SupabaseMembershipApprovalRoleAuthorizer(memberships, this.rolePolicy);
      const contexts = new SupabaseNamedExecutorContextProvider(
        identities,
        durableRequests,
        memberships,
      );
      const authorizer = new NamedExecutorFileMutationAuthorizer(
        contexts,
        grants,
        approvers,
        roles,
      );
      return await authorizer.authorize(request, operation);
    } catch {
      // Missing environment, invalid session, unavailable RPC or any other
      // infrastructure failure must never authorize a file mutation.
      return false;
    }
  }
}

/** Production entry point. createClient() is called for each authorization attempt. */
export function createRequestScopedSupabaseFileMutationAuthorizer(): FileMutationAuthorizer {
  return new RequestScopedSupabaseFileMutationAuthorizer({
    async createForCurrentRequest() {
      return await createClient();
    },
  });
}
