import Link from "next/link";

import styles from "./sign-in.module.css";

/** Link to the tenant's legal page (T-204). Only for pages a tenant host serves: `/legal` exists nowhere else. */
export function LegalLink() {
  return (
    <Link className={styles.legalLink} href="/legal" prefetch={false}>
      Legal information
    </Link>
  );
}
