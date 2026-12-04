import type { Metadata } from "next";
import type { ReactNode } from "react";

import { inter } from "@/components/auth/fonts";

// Root metadata is TerraOI (provider) identity for non-tenant routes. Tenant routes override the
// document title and favicon per host in the (tenant) layout's generateMetadata (T-204, #65).
export const metadata: Metadata = {
  title: "TerraOI",
  description: "Operational intelligence platform",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className={inter.variable}>{children}</body>
    </html>
  );
}
