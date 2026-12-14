import { hasFounderDashboardAccess } from "../../../core/founder-os/access-policy";

const accepted = ["FOUNDER", " founder ", "Founder"];
for (const role of accepted) {
  if (!hasFounderDashboardAccess(role)) {
    throw new Error(`Expected founder role to be accepted: ${role}`);
  }
}

const denied: unknown[] = [
  "ADMIN", "OWNER", "OPERATOR", "VIEWER", "", "FOUNDER_ADMIN", null, undefined, 1,
];
for (const role of denied) {
  if (hasFounderDashboardAccess(role)) {
    throw new Error(`Non-founder role unexpectedly received founder access: ${String(role)}`);
  }
}

console.log(JSON.stringify({
  test: "founder-dashboard-access-policy",
  acceptedRoles: accepted.length,
  deniedRoles: denied.length,
  status: "PASS",
}));
