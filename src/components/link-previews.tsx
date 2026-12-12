"use client";

// Slack-style link unfurls under a message: grey bar on the left, site name,
// bold blue title, description, image. Server fetches + caches OpenGraph tags
// (links.unfurl); here a module-level cache keeps each URL's card for the
// session so re-renders / channel switches never refetch.

import { memo, useEffect, useMemo, useState } from "react";

import { rpc } from "@/lib/backend/remote";

export type LinkPreview = {
  url: string;
  title: string;
  description?: string;
  image?: string;
  siteName: string;
};

const cache = new Map<string, LinkPreview | null>();
const inflight = new Map<string, Promise<void>>();

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;

/** external http(s) links in a message body (max 3, in order, no duplicates) */
export function linksIn(body: string): string[] {
  let text = "";
  const links: string[] = [];
  try {
    const ops = JSON.parse(body)?.ops ?? [];
    for (const op of ops) {
      if (typeof op.insert !== "string" || op.attributes?.code) continue;
      if (typeof op.attributes?.link === "string") links.push(op.attributes.link);
      else text += op.insert + " ";
    }
  } catch {
    text = body;
  }
  for (const m of text.matchAll(URL_RE)) links.push(m[0].replace(/[.,!?;:)\]'»]+$/, ""));
  const out: string[] = [];
  for (let l of links) {
    if (/^www\./i.test(l)) l = `https://${l}`;
    if (!/^https?:\/\//i.test(l)) continue;
    try {
      const u = new URL(l);
      if (typeof window !== "undefined" && u.origin === window.location.origin) continue;
    } catch {
      continue;
    }
    if (!out.includes(l)) out.push(l);
    if (out.length === 3) break;
  }
  return out;
}

function load(urls: string[]) {
  const missing = urls.filter((u) => !cache.has(u) && !inflight.has(u));
  if (!missing.length) return Promise.all(urls.map((u) => inflight.get(u))).then(() => {});
  const p = rpc<(LinkPreview | null)[]>("links.unfurl", { urls: missing })
    .then((res) => missing.forEach((u, i) => cache.set(u, res[i] ?? null)))
    .catch(() => missing.forEach((u) => cache.set(u, null)))
    .finally(() => missing.forEach((u) => inflight.delete(u)));
  missing.forEach((u) => inflight.set(u, p));
  return Promise.all(urls.map((u) => inflight.get(u))).then(() => {});
}

const Card = ({ p }: { p: LinkPreview }) => (
  <div className="mt-1.5 flex max-w-[520px] border-l-4 border-[#dddddd] pl-3" data-link-preview>
    <div className="min-w-0 flex-1">
      <div className="text-[13px] font-bold leading-5 text-[#1d1c1d]">{p.siteName}</div>
      <a
        href={p.url}
        target="_blank"
        rel="noopener noreferrer"
        className="block text-[15px] font-bold leading-[22px] text-[#1264a3] hover:underline"
      >
        {p.title}
      </a>
      {p.description && <p className="text-[15px] leading-[22px] text-[#1d1c1d] line-clamp-3">{p.description}</p>}
      {p.image && (
        <a href={p.url} target="_blank" rel="noopener noreferrer" className="mt-2 block">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={p.image}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            className="h-[200px] w-auto max-w-[360px] rounded-lg border border-black/10 object-cover"
            onError={(e) => ((e.currentTarget.parentElement as HTMLElement).style.display = "none")}
          />
        </a>
      )}
    </div>
  </div>
);

const LinkPreviewsInner = ({ body }: { body: string }) => {
  const urls = useMemo(() => linksIn(body), [body]);
  const [, bump] = useState(0);
  const ready = urls.every((u) => cache.has(u));
  useEffect(() => {
    if (!urls.length || ready) return;
    let live = true;
    void load(urls).then(() => live && bump((n) => n + 1));
    return () => {
      live = false;
    };
  }, [urls, ready]);
  const cards = urls.map((u) => cache.get(u)).filter((p): p is LinkPreview => !!p);
  if (!cards.length) return null;
  return (
    <>
      {cards.map((p) => (
        <Card key={p.url} p={p} />
      ))}
    </>
  );
};

/** renders nothing (and does no work) for messages without links */
export const LinkPreviews = memo(({ body }: { body: string }) =>
  /https?:\/\/|www\./i.test(body) ? <LinkPreviewsInner body={body} /> : null
);
LinkPreviews.displayName = "LinkPreviews";
