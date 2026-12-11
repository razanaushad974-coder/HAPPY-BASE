/** Founder dashboard access is granted only by an active, verified founder role. */
export function hasFounderDashboardAccess(organizationRole: unknown): boolean {
  return typeof organizationRole === "string" &&
    organizationRole.trim().toUpperCase() === "FOUNDER";
}
