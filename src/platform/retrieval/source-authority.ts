import { z } from "zod";

/**
 * What kind of source a version is (plan §7.1, #708): a vendor manual is not company policy. A reviewer
 * sets it (`set_source_authority_v1`), never an uploader or a model. It does not rank or grant anything.
 * The list is the check constraint on `source_versions.authority`.
 */
export const SourceAuthority = z.enum([
  "company_procedure",
  "client_specification",
  "vendor_manual",
  "field_note",
  "regulation",
  "unclassified",
]);
export type SourceAuthority = z.infer<typeof SourceAuthority>;
