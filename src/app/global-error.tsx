"use client";

import { useEffect } from "react";

/**
 * Last-resort screen when even the app shell failed (it replaces the root
 * layout, so no app styles here). Reloads by itself once the server answers.
 */
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
    const t = setInterval(async () => {
      try {
        const res = await fetch("/api/health", { cache: "no-store" });
        if (res.ok) window.location.reload();
      } catch {
        /* still down */
      }
    }, 3000);
    return () => clearInterval(t);
  }, [error]);

  return (
    <html lang="az">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          background: "#3f0e40",
          color: "#fff",
          fontFamily: "Lato, 'Segoe UI', system-ui, sans-serif",
          textAlign: "center",
        }}
      >
        <title>OpenPing</title>
        <main>
          <h1 style={{ fontSize: 20, margin: "0 0 8px" }}>Reconnecting to OpenPing…</h1>
          <p style={{ margin: "0 0 20px", color: "#e8d7e9" }}>The page will reload as soon as the server is back.</p>
          <button
            onClick={() => retry()}
            style={{
              border: 0,
              borderRadius: 6,
              padding: "8px 16px",
              fontWeight: 700,
              background: "#fff",
              color: "#3f0e40",
              cursor: "pointer",
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
