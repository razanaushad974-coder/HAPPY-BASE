import { redirect } from "next/navigation";
import { getVerifiedIdentity } from "@/lib/supabase/auth";
import FounderDashboardClient from "./founder-dashboard-client";

export const dynamic = "force-dynamic";

export default async function FounderPage() {
  let identity = null;
  try {
    identity = await getVerifiedIdentity();
  } catch {
    redirect("/login?error=configuration");
  }
  if (!identity) redirect("/login");

  return <FounderDashboardClient userId={identity.userId} />;
}
