"use client";

// Thin wrappers over ./react used by the feature `api/` hooks, so each of
// those files is a one-liner naming the backend function it talks to.

import { useCallback, useState } from "react";
import type { FunctionRef } from "./api";
import { useMutation, useQuery } from "./react";

/** A live query plus a loading flag (`data` is undefined until the first result). */
export function useLiveQuery<A, R>(fn: FunctionRef<A, R>, args?: A) {
  const data = useQuery(fn, args);
  return { data, isLoading: data === undefined };
}

export interface ActionCallbacks<R> {
  onSuccess?: (data: R) => void;
  onError?: (error: Error) => void;
  onSettled?: () => void;
  /** Re-throw a failure to the awaiting caller; otherwise `mutate` resolves to undefined. */
  throwError?: boolean;
}

type Phase = "pending" | "success" | "error" | "settled";

/**
 * A mutation with per-call callbacks and request flags. `mutate` never rejects
 * unless `throwError` is set; errors go to `onError` instead. `data`/`error`
 * are kept for API compatibility and stay null: callers read results from
 * the promise or `onSuccess`.
 */
export function useAction<A, R>(fn: FunctionRef<A, R>) {
  const run = useMutation(fn) as (args: A) => Promise<R>;
  const [phase, setPhase] = useState<Phase | null>(null);

  const mutate = useCallback(
    async (args: A, callbacks: ActionCallbacks<R> = {}): Promise<R | undefined> => {
      setPhase("pending");
      try {
        const result = await run(args);
        setPhase("success");
        callbacks.onSuccess?.(result);
        return result;
      } catch (err) {
        setPhase("error");
        callbacks.onError?.(err as Error);
        if (callbacks.throwError) throw err;
      } finally {
        setPhase("settled");
        callbacks.onSettled?.();
      }
    },
    [run]
  );

  return {
    mutate,
    data: null as R | null,
    error: null as Error | null,
    isPending: phase === "pending",
    isSuccess: phase === "success",
    isError: phase === "error",
    isSettled: phase === "settled",
  };
}
