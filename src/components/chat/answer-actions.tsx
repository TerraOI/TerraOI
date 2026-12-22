"use client";

import { useState } from "react";

import { AnswerFeedback } from "@/components/chat/feedback";
import { SaveKnowledge, submissionDraft } from "@/components/knowledge/save-knowledge";
import type { Answer } from "@/contracts/answer";

/**
 * T-302 controls under one delivered answer (plan §7.4, FAQ-0030): the ratings, and "Save as
 * knowledge" on an `answered` or `partial` answer only. A refusal has nothing to save.
 *
 * The submission draft lives here because a saved correction goes into it. The answer itself is only
 * read: neither control can change what is shown or stored.
 */
export function AnswerActions({ answer }: { answer: Answer }) {
  const [draft, setDraft] = useState(() => submissionDraft(answer));
  const saveable = answer.status === "answered" || answer.status === "partial";

  // Replaces the untouched answer text, but never the employee's own words: it is added after those.
  function carry(correction: string): void {
    setDraft((current) => (current === submissionDraft(answer) ? correction : `${current}\n\n${correction}`));
  }

  if (answer.status === "unavailable") return null;
  return (
    <>
      <AnswerFeedback runId={answer.runId} refused={answer.status === "refused"} onCorrectionSaved={carry} />
      {saveable ? <SaveKnowledge answer={answer} draft={draft} onDraftChange={setDraft} /> : null}
    </>
  );
}
