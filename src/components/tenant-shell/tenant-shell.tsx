import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";

import { PoweredBy } from "@/components/auth/powered-by";
import type { SignInBrand } from "@/components/auth/types";
import { BrandFact } from "@/components/brand/brand-fact";

import { NavDisclosure } from "./nav-disclosure";
import styles from "./tenant-shell.module.css";
import { WorkspaceLinks } from "./workspace-links";

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const FALLBACK = { primary: "#17252B", onPrimary: "#FFFFFF", accent: "#52636B" } as const;

function color(value: string, fallback: string): string {
  return HEX_COLOR.test(value) ? value : fallback;
}

function brandVariables(brand: SignInBrand): CSSProperties {
  return {
    "--primary": color(brand.primary, FALLBACK.primary),
    "--on-primary": color(brand.onPrimary, FALLBACK.onPrimary),
    "--accent": color(brand.accent, FALLBACK.accent),
  } as CSSProperties;
}

/**
 * Signed-in workspace chrome (plan §9.1). Services and projects stay empty until a permissioned
 * list exists — the shell does not invent experts or projects. Login stays outside this chrome;
 * `TenantFrame` makes that choice. Below 768px the nav collapses behind `NavDisclosure` (§9.3).
 *
 * `host` is the address the user is on, shown in the banner as the `data-brand-fact="routing"` island
 * in every mode (#65 category 2, ADR-0004 §7). Like `AuthShell`, it is a separate prop rather than a
 * `SignInBrand` field, which stays the projection of the validated brand (ADR-0004 §3).
 */
export function TenantShell({
  brand,
  host,
  csrfToken,
  children,
}: {
  brand: SignInBrand;
  host?: string;
  csrfToken?: string;
  children: ReactNode;
}) {
  return (
    <div className={styles.shell} style={brandVariables(brand)}>
      <header className={styles.banner} role="banner">
        <div>
          <p className={styles.name}>{brand.name}</p>
          {brand.tagline ? <p className={styles.tagline}>{brand.tagline}</p> : null}
          {host ? (
            <p className={styles.host}>
              Workspace address: <BrandFact kind="routing" host={host} />
            </p>
          ) : null}
        </div>
        {csrfToken ? (
          <form className={styles.signOut} action="/auth/sign-out" method="post">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <button className={styles.signOutButton} type="submit">
              Sign out
            </button>
          </form>
        ) : null}
      </header>
      <nav className={styles.nav} aria-label="Workspace">
        <NavDisclosure>
          <WorkspaceLinks />
          <section>
            <h2 className={styles.section}>Services</h2>
            <p className={styles.empty}>No services are available.</p>
          </section>
          <section>
            <h2 className={styles.section}>Projects</h2>
            <p className={styles.empty}>No projects are available.</p>
          </section>
        </NavDisclosure>
        {/* Outside the disclosure: the legal link and powered-mode attribution stay visible while the nav is closed. */}
        <Link className={styles.legalLink} href="/legal" prefetch={false}>
          Legal information
        </Link>
        {brand.showPoweredBy ? <PoweredBy /> : null}
      </nav>
      <main className={styles.main}>{children}</main>
    </div>
  );
}
