import { buildAdminPorts } from "@/platform/tenancy/admin-adapters";
import { handleProjectMemberAction } from "@/platform/tenancy/admin-service";

import { adminEnv, developmentHostOption } from "../../runtime";

// POST /admin/projects/members — add_project_member_v1 / remove_project_member_v1 (T-202, #559).
// Host comes from request.url (ADR-0006 rule 3), never from x-toi-routed-host.
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  const devHost = developmentHostOption();
  return handleProjectMemberAction({
    request,
    ports: buildAdminPorts(adminEnv()),
    hostOptions: devHost === undefined ? undefined : { developmentHost: devHost },
  });
}
