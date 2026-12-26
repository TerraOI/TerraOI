import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";

import { ProjectMembers } from "@/components/admin/project-members";
import { buildAdminPorts } from "@/platform/tenancy/admin-adapters";
import { buildAdminProjectView } from "@/platform/tenancy/admin-service";

import { adminEnv, adminPageRequest, developmentHostOption } from "../../runtime";

export const dynamic = "force-dynamic";

// T-202, #559: who is in one project. The id in the path is a claim that the database checks.
export default async function AdminProjectPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const headerList = await headers();
  const devHost = developmentHostOption();
  const view = await buildAdminProjectView({
    request: adminPageRequest(headerList, "/admin/projects"),
    ports: buildAdminPorts(adminEnv()),
    hostOptions: devHost === undefined ? undefined : { developmentHost: devHost },
    projectId,
  });

  switch (view.kind) {
    case "redirect":
      redirect(view.location);
    case "ready":
      return (
        <ProjectMembers
          csrfToken={view.csrfToken}
          project={view.project}
          members={view.members}
          candidates={view.candidates}
          userId={view.userId}
        />
      );
    case "no_access":
    case "not_found":
    case "unavailable":
      return (
        <section>
          <h1>Project members</h1>
          <p role="status">{view.message}</p>
          <p>
            <Link href="/admin/projects">Back to projects</Link>
          </p>
        </section>
      );
    default: {
      const _exhaustive: never = view;
      return _exhaustive;
    }
  }
}
