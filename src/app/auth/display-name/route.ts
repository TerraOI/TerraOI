import { getCloudflareContext } from "@opennextjs/cloudflare";

import { buildIdentityPorts, type IdentityEnv } from "@/platform/identity/adapters";
import { handleSaveDisplayName } from "@/platform/identity/display-name";

// POST /auth/display-name — a member saves their own display name (#878). Tenant only from `request.url`.
export const dynamic = "force-dynamic";

function identityEnv(): Partial<IdentityEnv> {
  try {
    return getCloudflareContext().env as Partial<IdentityEnv>;
  } catch {
    return {};
  }
}

export function POST(request: Request): Promise<Response> {
  return handleSaveDisplayName({ request, ports: buildIdentityPorts(identityEnv()) });
}
