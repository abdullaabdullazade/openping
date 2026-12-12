"use client";

// React bindings with the same shape as convex/react (useQuery, useMutation,
// usePaginatedQuery) so feature hooks stay unchanged. Two transports:
// - server: Rust API over HTTP, live updates over WebSocket (default)
// - mock:   in-browser store (NEXT_PUBLIC_BACKEND=mock)

import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { FunctionRef, PaginationResult } from "./api";
import { BACKEND_MODE } from "./mode";
import { mutate, readQuery, subscribeQuery } from "./remote";
import { getServerVersion, getVersion, subscribe } from "./store";

const isServer = BACKEND_MODE === "server";

function useStoreVersion() {
  return useSyncExternalStore(isServer ? noopSub : subscribe, getVersion, getServerVersion);
}
const noopSub = () => () => {};

/** Subscribe to one remote query; undefined while loading. */
function useRemote<R>(name: string, args: unknown, skip: boolean): R | undefined {
  const key = JSON.stringify(args ?? {});
  const sub = useCallback(
    (l: () => void) => (skip ? () => {} : subscribeQuery(name, JSON.parse(key), l)),
    [name, key, skip]
  );
  const get = useCallback(() => {
    if (skip) return undefined;
    const e = readQuery(name, JSON.parse(key));
    return e?.loaded ? e.data : undefined;
  }, [name, key, skip]);
  return useSyncExternalStore(sub, get, () => undefined) as R | undefined;
}

export function useQuery<A, R>(fn: FunctionRef<A, R>, args?: A | "skip"): R | undefined {
  const version = useStoreVersion();
  const skip = args === "skip";
  const remote = useRemote<R>(fn.name, skip ? {} : args, !isServer || skip);
  const key = JSON.stringify(args ?? {});
  const local = useMemo(() => {
    if (isServer || version < 0 || skip) return undefined;
    try {
      return fn.handler((args ?? {}) as A);
    } catch (e) {
      console.warn("[backend] query failed:", e);
      return null as R;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fn, key, version]);
  return isServer ? remote : local;
}

type MutationArgs<A> = Record<string, never> extends A ? [args?: A] : [args: A];

export function useMutation<A, R>(fn: FunctionRef<A, R>) {
  return useCallback(
    async (...[args]: MutationArgs<A>): Promise<R> => {
      if (!isServer) return fn.handler((args ?? {}) as A);
      // refetches what the server says changed (or everything), without
      // waiting for the WebSocket round-trip
      return mutate<R>(fn.name, args ?? {});
    },
    [fn]
  );
}

export type PaginationStatus = "LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PaginatedRef = FunctionRef<any, PaginationResult<any>>;

export function usePaginatedQuery<F extends PaginatedRef>(
  fn: F,
  args: Omit<F["_args"], "paginationOpts"> | "skip",
  options: { initialNumItems: number }
) {
  type T = F["_returnType"]["page"][number];
  type Res = PaginationResult<T>;
  const version = useStoreVersion();
  const [numItems, setNumItems] = useState(options.initialNumItems);
  const skip = args === "skip";
  const key = JSON.stringify(args);
  const fullArgs = skip ? {} : { ...(args as object), paginationOpts: { numItems, cursor: null } };

  const remote = useRemote<Res>(fn.name, fullArgs, !isServer || skip);
  // keep showing the previous page while a bigger one loads ("load more")
  const [last, setLast] = useState<{ key: string; res: Res } | null>(null);
  if (remote && (last?.res !== remote || last.key !== key)) setLast({ key, res: remote });
  const remoteShown = remote ?? (last?.key === key ? last.res : undefined);
  const loadingMore = isServer && !remote && !!remoteShown;

  const local = useMemo(() => {
    if (isServer || version < 0 || skip) return undefined;
    try {
      return fn.handler({ ...(args as object), paginationOpts: { numItems, cursor: null } }) as Res;
    } catch (e) {
      console.warn("[backend] paginated query failed:", e);
      return { page: [], isDone: true, continueCursor: "" } as Res;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fn, key, version, numItems]);

  const result = isServer ? remoteShown : local;
  const status = (
    !result ? "LoadingFirstPage" : loadingMore ? "LoadingMore" : result.isDone ? "Exhausted" : "CanLoadMore"
  ) as PaginationStatus;

  const loadMore = useCallback((n: number) => setNumItems((c) => c + n), []);

  return { results: (result?.page ?? []) as T[], status, loadMore, isLoading: !result };
}
