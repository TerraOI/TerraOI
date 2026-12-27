import { useId, useRef, useState } from "react";

import { maxDataClass } from "@/contracts/data-class";
import { dataClassLabel } from "@/platform/forms/template-schema";

import formStyles from "../forms/forms.module.css";
import type { EvidencePickerCase, Quote } from "./evidence-picker";
import styles from "./evidence-picker.module.css";

const UNCONFIRMED =
  "The approval could not be confirmed. Your quotes are still here. Open the case in another tab to see whether it was approved before you try again.";

/** Approving the case with the chosen quotes. The server names the reviewer, and works out all the rest. */
export function EvidenceApproval({
  item,
  csrfToken,
  quotes,
  sending,
  onChange,
}: {
  item: EvidencePickerCase;
  csrfToken: string;
  quotes: ReadonlyArray<Quote>;
  sending: boolean;
  onChange: (state: "open" | "sending" | "done") => void;
}) {
  const id = useId();
  const busy = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const raised = maxDataClass([item.dataClass, ...quotes.map((quote) => quote.dataClass)]);

  async function send(): Promise<string | null> {
    try {
      const response = await fetch("/evals/decide", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          csrfToken,
          caseId: item.id,
          revision: item.revision,
          decision: "approve",
          evidence: quotes.map(({ sourceVersionId, chunkId, quotedText }) => ({ sourceVersionId, chunkId, quotedText })),
        }),
      });
      const body = (await response.json()) as { ok?: unknown; message?: unknown } | null;
      if (response.ok && body?.ok === true) return null;
      return typeof body?.message === "string" ? body.message : UNCONFIRMED;
    } catch {
      return UNCONFIRMED;
    }
  }

  async function approve() {
    if (busy.current) return;
    if (quotes.length === 0) {
      setError("Choose at least one quote first.");
      return;
    }
    busy.current = true;
    setError(null);
    onChange("sending");
    const problem = await send();
    busy.current = false;
    setError(problem);
    onChange(problem === null ? "done" : "open");
  }

  return (
    <section className={styles.section} aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`} className={formStyles.cardTitle}>
        Approve
      </h2>
      <div id={`${id}-effects`} className={formStyles.helpText}>
        <p>Approve only if the question, the answer points and the quotes are right. You are recorded as the approver.</p>
        <p>If a document belongs to a project, only people who can read that project&apos;s documents will see the case.</p>
        {raised === item.dataClass ? null : (
          <p>
            <strong>
              Approving raises the case from {dataClassLabel(item.dataClass)} to {dataClassLabel(raised)}, the class of a
              document you quoted.
            </strong>
          </p>
        )}
      </div>
      {error === null ? null : (
        <p className={formStyles.errorBanner} role="alert">
          {error}
        </p>
      )}
      <div className={formStyles.actions}>
        <button
          type="button"
          className={formStyles.primaryButton}
          aria-disabled={sending}
          aria-describedby={`${id}-effects`}
          onClick={() => void approve()}
        >
          {sending ? "Approving…" : "Approve with these quotes"}
        </button>
      </div>
    </section>
  );
}
