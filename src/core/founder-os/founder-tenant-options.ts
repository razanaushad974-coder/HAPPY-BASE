export type FounderTenantOption = {
  organizationId: string;
  workspaceId: string;
  organizationRole: "FOUNDER";
  workspaceRole: string;
  organizationName?: string;
  workspaceName?: string;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Treat RPC output as untrusted data. Only exact FOUNDER organization roles
 * with active-scope IDs are eligible; malformed rows fail the whole response.
 */
export function parseFounderTenantOptions(value: unknown): FounderTenantOption[] | null {
  if (!Array.isArray(value) || value.length > 100) return null;

  const options: FounderTenantOption[] = [];
  const seen = new Set<string>();

  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (
      typeof row.organization_id !== "string" ||
      typeof row.workspace_id !== "string" ||
      typeof row.organization_role !== "string" ||
      typeof row.workspace_role !== "string" ||
      !UUID_PATTERN.test(row.organization_id) ||
      !UUID_PATTERN.test(row.workspace_id) ||
      row.organization_role.trim().toUpperCase() !== "FOUNDER" ||
      !row.workspace_role.trim()
    ) return null;

    const organizationName = typeof row.organization_name === "string" ? row.organization_name.trim() : undefined;
    const workspaceName = typeof row.workspace_name === "string" ? row.workspace_name.trim() : undefined;
    if ((row.organization_name !== undefined && (!organizationName || organizationName.length > 120)) ||
        (row.workspace_name !== undefined && (!workspaceName || workspaceName.length > 120))) return null;

    const organizationId = row.organization_id.toLowerCase();
    const workspaceId = row.workspace_id.toLowerCase();
    const key = `${organizationId}:${workspaceId}`;
    if (seen.has(key)) return null;
    seen.add(key);
    options.push({
      organizationId,
      workspaceId,
      organizationRole: "FOUNDER",
      workspaceRole: row.workspace_role.trim(),
      ...(organizationName ? { organizationName } : {}),
      ...(workspaceName ? { workspaceName } : {}),
    });
  }

  return options.sort((a, b) =>
    a.organizationId.localeCompare(b.organizationId) ||
    a.workspaceId.localeCompare(b.workspaceId)
  );
}
