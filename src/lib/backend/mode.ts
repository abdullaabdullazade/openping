/**
 * "server" (default): talk to the Rust server through /api (Next rewrites it).
 * "mock": in-browser demo store, no server needed (NEXT_PUBLIC_BACKEND=mock).
 */
export const BACKEND_MODE: "server" | "mock" =
  process.env.NEXT_PUBLIC_BACKEND === "mock" ? "mock" : "server";

export const WS_URL = process.env.NEXT_PUBLIC_WS_URL ?? "ws://localhost:4200/api/ws";
