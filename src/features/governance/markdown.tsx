// Small, safe markdown renderer for the terms of service: headings, paragraphs,
// lists, **bold**, *italic*, `code` and [links](https://…). Builds React nodes
// (never HTML strings), so admin-written text can't inject markup or scripts.

import type { ReactNode } from "react";

const safeHref = (u: string) => /^(https?:\/\/|mailto:|\/(?!\/))/i.test(u.trim());

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  // order matters: links, code, bold, italic
  const re = /\[([^\]]+)\]\(([^)\s]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|_([^_]+)_/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${i++}`;
    if (m[1] !== undefined) {
      out.push(
        safeHref(m[2]) ? (
          <a key={k} href={m[2]} target="_blank" rel="noopener noreferrer" className="text-[#1264a3] underline">
            {m[1]}
          </a>
        ) : (
          m[1]
        )
      );
    } else if (m[3] !== undefined) {
      out.push(
        <code key={k} className="rounded bg-[#f8f8f8] px-1 font-mono text-[13px]">
          {m[3]}
        </code>
      );
    } else if (m[4] !== undefined) {
      out.push(<strong key={k}>{m[4]}</strong>);
    } else {
      out.push(<em key={k}>{m[5] ?? m[6]}</em>);
    }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // mutable state shared with flush() (an object, so TypeScript doesn't narrow it)
  const st: { para: string[]; list: { ordered: boolean; items: string[] } | null } = { para: [], list: null };
  const flush = () => {
    const k = `b${blocks.length}`;
    if (st.para.length) {
      blocks.push(
        <p key={k} className="my-2">
          {inline(st.para.join(" "), k)}
        </p>
      );
      st.para = [];
    }
    const list = st.list;
    if (list) {
      const items = list.items.map((it, i) => <li key={i}>{inline(it, `${k}-${i}`)}</li>);
      blocks.push(
        list.ordered ? (
          <ol key={`${k}l`} className="my-2 list-decimal pl-6">
            {items}
          </ol>
        ) : (
          <ul key={`${k}l`} className="my-2 list-disc pl-6">
            {items}
          </ul>
        )
      );
      st.list = null;
    }
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (!line.trim()) {
      flush();
    } else if (h) {
      flush();
      const k = `h${blocks.length}`;
      const cls = h[1].length === 1 ? "mt-4 mb-2 text-[20px] font-bold" : h[1].length === 2 ? "mt-4 mb-2 text-[17px] font-bold" : "mt-3 mb-1 text-[15px] font-bold";
      blocks.push(
        <p key={k} role="heading" aria-level={h[1].length} className={cls}>
          {inline(h[2], k)}
        </p>
      );
    } else if (ul || ol) {
      if (st.para.length) flush();
      const ordered = !!ol;
      if (st.list && st.list.ordered !== ordered) flush();
      const cur = st.list ?? { ordered, items: [] };
      st.list = cur;
      cur.items.push((ul ?? ol)![1]);
    } else {
      if (st.list) flush();
      st.para.push(line.trim());
    }
  }
  flush();
  return <div className="text-[15px] leading-relaxed text-[#1d1c1d]">{blocks}</div>;
}
