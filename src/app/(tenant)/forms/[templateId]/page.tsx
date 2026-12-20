import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { FormRenderer } from "@/components/forms/form-renderer";
import { buildFormsPorts } from "@/platform/forms/adapters";
import { buildFormDetailView } from "@/platform/forms/forms-service";

import { developmentHostOption, formsEnv, formsPageRequest } from "../runtime";

export const dynamic = "force-dynamic";

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function FormDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ templateId: string }>;
  searchParams: Promise<{ supersedes?: string | string[]; draft?: string | string[] }>;
}) {
  const headerList = await headers();
  const { templateId } = await params;
  const query = await searchParams;
  const supersedesSubmissionId = firstParam(query.supersedes);
  const draftSubmissionId = firstParam(query.draft);
  const devHost = developmentHostOption();

  const view = await buildFormDetailView({
    request: formsPageRequest(headerList, `/forms/${encodeURIComponent(templateId)}`),
    templateId,
    supersedesSubmissionId,
    draftSubmissionId,
    ports: buildFormsPorts(formsEnv()),
    hostOptions: devHost === undefined ? undefined : { developmentHost: devHost },
  });

  switch (view.kind) {
    case "redirect":
      redirect(view.location);
    case "ready":
      return (
        <FormRenderer
          // "Create correction" and draft links change only the query string, which keeps this component
          // mounted: the key gives each draft and correction its own state. Both ids, in fixed places,
          // because a submitted draft keeps its id and its correction must still be a different form.
          key={`draft:${view.draftSubmissionId ?? ""}|supersedes:${view.supersedesSubmissionId ?? ""}`}
          template={view.template}
          fields={view.fields}
          csrfToken={view.csrfToken}
          supersedesSubmissionId={view.supersedesSubmissionId}
          draftSubmissionId={view.draftSubmissionId}
          initialValues={view.initialValues}
        />
      );
    case "no_access":
    case "not_found":
    case "unavailable":
      return (
        <section>
          <h1>Forms</h1>
          <p role="status">{view.message}</p>
        </section>
      );
    default: {
      const _exhaustive: never = view;
      return _exhaustive;
    }
  }
}
