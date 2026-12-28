import type { DataClass } from "@/contracts/data-class";
import type { SourceAuthority } from "@/platform/retrieval/source-authority";

/** How the document pages name a data class (plan §6.2). */
export const DATA_CLASS_LABEL: Record<DataClass, string> = {
  public: "Public",
  internal: "Internal",
  client_confidential: "Client confidential",
  restricted: "Restricted",
};

/** How the document pages name what kind of source a document is (plan §7.1, #708). */
export const SOURCE_AUTHORITY_LABEL: Record<SourceAuthority, string> = {
  unclassified: "Not classified",
  company_procedure: "Company procedure",
  client_specification: "Client specification",
  vendor_manual: "Vendor manual",
  field_note: "Field note",
  regulation: "Regulation",
};
