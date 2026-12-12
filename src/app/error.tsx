"use client";

import { useEffect } from "react";
import { RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";

/**
 * A page that crashed (usually a request that failed while the server was
 * restarting). Tries again by itself a few times before asking.
 */
export default function PageError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
    // send the crash to the web server's client-errors.log
    const e = error instanceof Error ? error : new Error(String(error));
    void fetch("/client-error", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: location.href,
        message: e.message,
        digest: (e as Error & { digest?: string }).digest,
        stack: e.stack,
      }),
    }).catch(() => {});
    let tries = 0;
    const t = setInterval(() => {
      if (++tries > 5) return clearInterval(t);
      if (navigator.onLine) retry();
    }, 4000);
    return () => clearInterval(t);
  }, [error, retry]);

  return (
    <div className="flex h-full min-h-[60vh] flex-col items-center justify-center gap-3 p-6 text-center">
      <h2 className="text-lg font-bold">Something went wrong loading this page</h2>
      <p className="max-w-sm text-sm text-muted-foreground">
        OpenPing will try again in a moment. Your messages are safe.
      </p>
      {error instanceof Error && (
        <details className="max-w-md text-left text-xs text-muted-foreground">
          <summary className="cursor-pointer">Details</summary>
          <pre className="mt-1 whitespace-pre-wrap break-all">
            {error.message}
            {"digest" in error && error.digest ? `\n(${String(error.digest)})` : ""}
            {error.stack ? `\n${error.stack.split("\n").slice(0, 6).join("\n")}` : ""}
          </pre>
        </details>
      )}
      <div className="flex gap-2">
        <Button onClick={() => retry()}>
          <RefreshCw className="mr-2 size-4" /> Try again
        </Button>
        <Button variant="outline" onClick={() => window.location.assign("/")}>
          Go home
        </Button>
      </div>
    </div>
  );
}
