import { z } from "zod";

import { ClaimType, RefusalKey } from "@/contracts/answer";
import { CaseType, ExpectedAnswerStatus } from "@/contracts/eval-case";

import { NOT_BLANK, storable } from "./approve-with-evidence";

/** The limits count UTF-16 units, as SQL and the format do. */
const text = (limit: number) =>
  z.string().refine((value) => value.length <= limit && NOT_BLANK.test(value) && storable(value));

/**
 * What a reviewer may change in a case (#674, owner decision 2026-12-24): only the fields that changed. Strict, so
 * a source, a data class or an author sent with it is an error. This checks each field alone. SQL checks how they
 * fit together (`eval_case_edited_payload`), under the lock.
 */
export const EvalCaseEdits = z
  .strictObject({
    question: text(4000),
    expectedAnswerPoints: z.array(text(2000)).min(1),
    forbiddenClaims: z.array(text(2000)),
    expectedClaimTypes: z.array(ClaimType).min(1),
    caseType: CaseType,
    expectedAnswerStatus: ExpectedAnswerStatus,
    /** Null takes it away. */
    expectedRefusalKey: RefusalKey.nullable(),
    citationRequired: z.boolean(),
  })
  .partial()
  .refine((edits) => Object.keys(edits).length > 0);
export type EvalCaseEdits = z.infer<typeof EvalCaseEdits>;
