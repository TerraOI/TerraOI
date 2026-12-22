"use client";

import Link from "next/link";

import styles from "../admin/admin.module.css";
import { CaseReview, type CaseReviewCase, type CaseReviewDecision, type CaseReviewOutcome } from "./case-review";

const UNCONFIRMED = 
  "The decision could not be confirmed. If you typed a reason, copy it first. Then reload this page to see whether it was saved.";

/** One case with its decision posted to `/evals/decide`. The server names the reviewer and the time. */
export function CaseDecision({ item, csrfToken }: { item: CaseReviewCase; csrfToken: string }) {
  async function onDecide(input: CaseReviewDecision): Promise<CaseReviewOutcome> {
    try {
      const response = await fetch("/evals/decide", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ csrfToken, ...input }),
      });
      const body = (await response.json()) as { ok?: unknown; message?: unknown } | null;
      if (response.ok && body?.ok === true) return { ok: true };
      return { ok: false, message: typeof body?.message === "string" ? body.message : UNCONFIRMED };
    } catch {
      return { ok: false, message: UNCONFIRMED };
    }
  }

  return (
    <>
      <Link className={styles.backLink} href="/evals">
        Back to all eval cases
      </Link>
      <CaseReview cases={[item]} onDecide={onDecide} />
    </>
  );
}
