"use client";

// React bindings with the same shape as convex/react (useQuery, useMutation,
// usePaginatedQuery) so feature hooks stay unchanged. Two transports:
// - server: Rust API over HTTP, live updates over WebSocket (default)
// - mock:   in-browser store (NEXT_PUBLIC_BACKEND=mock)

import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { FunctionRef, PaginationResult } from "./api";
import { BACKEND_MODE } from "./mode";
import { mutate, readQuery, subscribeQuery } from "./remote";
import { growPages, joinPages, splitFullPages, type PageOpts } from "./pages";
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

/** Several pages of one query as one external store; undefined until all are loaded. */
function pagesStore<R>(name: string, key: string, skip: boolean) {
  const [base, opts] = JSON.parse(key) as [object, PageOpts[]];
  const all = skip ? [] : opts.map((paginationOpts) => ({ ...base, paginationOpts }));
  let prev: R[] | undefined;
  return {
    sub: (l: () => void) => {
      const offs = all.map((a) => subscribeQuery(name, a, l));
      return () => offs.forEach((off) => off());
    },
    get: () => {
      const entries = all.map((a) => readQuery(name, a));
      if (skip || entries.some((e) => !e?.loaded || !e.data)) return undefined;
      // same array while no page changed (useSyncExternalStore compares it)
      if (!prev || entries.some((e, i) => e!.data !== prev![i])) prev = entries.map((e) => e!.data as R);
      return prev;
    },
  };
}

function useRemotePages<R>(name: string, args: unknown, pages: PageOpts[], skip: boolean): R[] | undefined {
  const key = JSON.stringify([args, pages]);
  const store = useMemo(() => pagesStore<R>(name, key, skip), [name, key, skip]);
  return useSyncExternalStore(store.sub, store.get, () => undefined);
}

export function usePaginatedQuery<F extends PaginatedRef>(
  fn: F,
  args: Omit<F["_args"], "paginationOpts"> | "skip",
  options: { initialNumItems: number }
) {
  type T = F["_returnType"]["page"][number];
  type Res = PaginationResult<T>;
  const version = useStoreVersion();
  const skip = args === "skip";
  const key = JSON.stringify(args);
  const first: PageOpts[] = [{ numItems: options.initialNumItems, cursor: null }];
  const [paged, setPaged] = useState({ key, pages: first });
  // another channel / DM / thread: start from its newest page
  const pages = paged.key === key ? paged.pages : first;
  if (paged.key !== key) setPaged({ key, pages: first });

  const remotePages = useRemotePages<Res>(fn.name, skip ? {} : args, pages, !isServer || skip);
  const split = remotePages ? splitFullPages(pages, remotePages) : pages;
  if (split !== pages) setPaged({ key, pages: split });
  const remote = useMemo<Res | undefined>(
    () => remotePages && { ...remotePages[remotePages.length - 1], page: joinPages<T>(remotePages) },
    [remotePages]
  );
  // keep showing what we had while another page loads ("load more")
  const [last, setLast] = useState<{ key: string; res: Res } | null>(null);
  if (remote && (last?.res !== remote || last.key !== key)) setLast({ key, res: remote });
  const remoteShown = remote ?? (last?.key === key ? last.res : undefined);
  const loadingMore = isServer && !remote && !!remoteShown;

  // the in-browser store has no page limit: one growing page
  const [extra, setExtra] = useState(0);
  const numItems = options.initialNumItems + extra;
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

  const loadMore = useCallback(
    (n: number) => {
      if (!isServer) return setExtra((c) => c + n);
      if (!remote) return; // still loading the previous one
      // from `pages`, not the latest state: calling twice loads one page
      setPaged({ key, pages: growPages(pages, remote, n) });
    },
    [key, pages, remote]
  );
  const items = useMemo(() => (result?.page ?? []) as T[], [result]);

  return { results: items, status, loadMore, isLoading: !result };
}
