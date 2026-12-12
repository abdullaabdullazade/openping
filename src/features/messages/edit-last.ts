"use client";

// ↑ in an empty composer: the list for that place opens your last message for editing.

import { useEffect, useRef } from "react";

const listeners = new Map<string, Set<() => void>>();

export function requestEditLast(key: string) {
  listeners.get(key)?.forEach((l) => l());
}

export function useEditLastRequest(key: string | undefined, onRequest: () => void) {
  const cb = useRef(onRequest);
  useEffect(() => {
    cb.current = onRequest;
  });
  useEffect(() => {
    if (!key) return;
    const l = () => cb.current();
    if (!listeners.has(key)) listeners.set(key, new Set());
    listeners.get(key)!.add(l);
    return () => {
      listeners.get(key)?.delete(l);
    };
  }, [key]);
}
