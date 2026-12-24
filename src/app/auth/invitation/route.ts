import { getCloudflareContext } from "@opennextjs/cloudflare";

import { buildIdentityPorts, type IdentityEnv } from "@/platform/identity/adapters";
import { handleOpenInvitation } from "@/platform/identity/open-invitation";

// POST /auth/invitation — the /invitation page hands over the token from an invitation link (#558). Every
// decision lives in src/platform/identity; the tenant comes only from `request.url` (ADR-0006 rule 3).
export const dynamic = "force-dynamic";

function identityEnv(): Partial<IdentityEnv> {
  try {
    return getCloudflareContext().env as Partial<IdentityEnv>;
  } catch {
    return {};
  }
}

export function POST(request: Request): Promise<Response> {
  return handleOpenInvitation({ request, ports: buildIdentityPorts(identityEnv()) });
}
