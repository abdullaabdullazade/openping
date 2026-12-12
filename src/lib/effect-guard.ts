"use client";

// Safety net for "TypeError: x is not a function" thrown by React while it
// tears down an effect: React calls whatever an effect (or a
// useSyncExternalStore subscribe) returned as its clean-up. If some code -
// ours or a library's - returns anything other than a function, the whole
// page used to crash. Here such a value is dropped and reported (with the
// effect's own source, findable in the bundle) to /client-error, so the
// culprit can be fixed while users keep working. Costs nothing until it fires.
import * as React from "react";

type Cleanup = (() => void) | void;
const reported = new Set<string>();

function report(kind: string, value: unknown, site: string) {
  const key = `${kind}:${site}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.error(`[effect-guard] ${kind} returned ${typeof value} instead of a clean-up function`, site);
  void fetch("/client-error", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: location.href, message: `[effect-guard] ${kind} returned ${typeof value}`, stack: site }),
  }).catch(() => {});
}

const clean = (kind: string, value: unknown, fn: () => unknown): Cleanup => {
  if (value === undefined || typeof value === "function") return value as Cleanup;
  report(kind, value, String(fn).slice(0, 600));
  return undefined;
};

type EffectHook = (effect: () => unknown, deps?: readonly unknown[]) => void;
type StoreHook = <T>(subscribe: (l: () => void) => unknown, get: () => T, server?: () => T) => T;

function install() {
  const R = React as unknown as Record<string, unknown> & { __effectGuard?: boolean };
  // the module namespace may be frozen; React's CommonJS exports object isn't
  const target = ((R as { default?: Record<string, unknown> }).default ?? R) as Record<string, unknown> & { __effectGuard?: boolean };
  if (target.__effectGuard) return;
  try {
    for (const name of ["useEffect", "useLayoutEffect", "useInsertionEffect"] as const) {
      const orig = target[name] as EffectHook;
      target[name] = ((effect: () => unknown, deps?: readonly unknown[]) => {
        return orig(() => clean(name, effect(), effect), deps);
      }) as EffectHook;
    }
    const origStore = target.useSyncExternalStore as StoreHook;
    target.useSyncExternalStore = (<T,>(subscribe: (l: () => void) => unknown, get: () => T, server?: () => T) => {
      // keep the wrapper stable per subscribe so React doesn't resubscribe every render
      let wrapped = guarded.get(subscribe);
      if (!wrapped) {
        wrapped = (l: () => void) => clean("useSyncExternalStore subscribe", subscribe(l), subscribe as () => unknown) ?? (() => {});
        guarded.set(subscribe, wrapped);
      }
      return origStore(wrapped, get, server);
    }) as StoreHook;
    target.__effectGuard = true;
    (window as unknown as { __effectGuard?: boolean }).__effectGuard = true;
  } catch {
    /* exports not writable in this build: nothing to do */
  }
}
const guarded = new WeakMap<object, (l: () => void) => unknown>();

if (typeof window !== "undefined") install();
