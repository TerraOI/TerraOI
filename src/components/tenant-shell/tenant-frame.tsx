"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";

import type { SignInBrand } from "@/components/auth/types";

import { TenantShell } from "./tenant-shell";

/**
 * Login keeps its own screen, and so do the legal and invitation pages: signed-out people read them, and the shell's
 * sign-out and workspace menu would be wrong for them. Every other route in the tenant group gets the
 * shell.
 */
const STANDALONE_PATHS: readonly string[] = ["/login", "/legal", "/invitation"];

export function TenantFrame({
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
  const pathname = usePathname();
  if (STANDALONE_PATHS.includes(pathname)) return children;
  return (
    <TenantShell brand={brand} host={host} csrfToken={csrfToken}>
      {children}
    </TenantShell>
  );
}
