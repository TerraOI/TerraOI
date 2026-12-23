import type { DataClass } from "@/contracts/data-class";

/** How the document pages name a data class (plan §6.2). */
export const DATA_CLASS_LABEL: Record<DataClass, string> = {
  public: "Public",
  internal: "Internal",
  client_confidential: "Client confidential",
  restricted: "Restricted",
};
