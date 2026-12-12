import type { Metadata } from "next";
import type { ReactNode } from "react";
import { NuqsAdapter } from "nuqs/adapters/next/app";
import { Toaster } from "sonner";

import "@fontsource/lato/400.css";
import "@fontsource/lato/700.css";
import "@fontsource/lato/900.css";
import "./globals.css";
import "./theme-dark.css";
import "../features/workspaces/components/create-workspace-modal";
import { BackendProvider } from "@/components/backend-provider";
import { JotaiProvider } from "@/components/jotai-provider";
import { Modals } from "@/components/modals";
import { Notifications } from "@/components/notifications";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: BRAND.name, description: BRAND.tagline };

// set the theme before first paint (see src/lib/theme.ts)
const THEME_SCRIPT = `try{var t=localStorage.getItem("openping.theme");if(t==="dark"||(t==="system"&&matchMedia("(prefers-color-scheme: dark)").matches))document.documentElement.classList.add("dark")}catch(e){}`;

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="az" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="font-sans antialiased">
        <NuqsAdapter>
          <BackendProvider>
            {/* app-wide state, toasts, global dialogs and desktop notifications */}
            <JotaiProvider>
              <Toaster />
              <Modals />
              <Notifications />
              {children}
            </JotaiProvider>
          </BackendProvider>
        </NuqsAdapter>
      </body>
    </html>
  );
}
