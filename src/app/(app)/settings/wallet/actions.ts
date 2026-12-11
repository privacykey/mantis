"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { audit } from "@/lib/audit";
import { clientIpFromHeaders } from "@/lib/request-info";
import { getSessionApiKey } from "@/lib/session";
import { deleteWalletConfig } from "@/lib/installers/wallet-store";

export async function deleteWalletConfigAction(): Promise<void> {
  const session = await getSessionApiKey();
  if (!session) return;
  if (!session.isAdmin) return;
  await deleteWalletConfig();
  const h = await headers();
  await audit({
    type: "wallet_config.cleared",
    actorApiKeyId: session.id,
    actorLabel: session.name,
    subjectKind: "wallet_config",
    subjectId: "default",
    ip: clientIpFromHeaders((n) => h.get(n)),
  });
  revalidatePath("/settings/wallet");
}
