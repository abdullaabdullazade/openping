"use client";

import type { ReactNode } from "react";
import { Provider } from "jotai";

/** Gives the client tree its own jotai store (modal open/closed atoms). */
export function JotaiProvider({ children }: { children: ReactNode }) {
  return <Provider>{children}</Provider>;
}
