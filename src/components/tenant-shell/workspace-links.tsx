"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import styles from "./tenant-shell.module.css";

const LINKS = [
  { href: "/chat", label: "Assistant" },
  { href: "/forms", label: "Forms" },
  { href: "/knowledge/upload", label: "Add a document" },
  { href: "/knowledge/review", label: "Review documents" },
  { href: "/evals", label: "Review eval cases" },
  { href: "/admin", label: "Admin" },
  { href: "/account", label: "Your account" },
] as const;

function currentValue(pathname: string | null, href: string): "page" | "true" | undefined {
  if (pathname === href) return "page";
  return pathname?.startsWith(`${href}/`) ? "true" : undefined;
}

/**
 * The workspace's own areas (#658, plan §9.1). The same links for every member: the shell reads no
 * roles, and each page already refuses a member who may not use it. `prefetch={false}` because every
 * one of them is a dynamic page that would read the session and the database just by being linked.
 */
export function WorkspaceLinks() {
  const pathname = usePathname();
  return (
    <ul className={styles.links}>
      {LINKS.map(({ href, label }) => (
        <li key={href}>
          <Link className={styles.link} href={href} prefetch={false} aria-current={currentValue(pathname, href)}>
            {label}
          </Link>
        </li>
      ))}
    </ul>
  );
}
