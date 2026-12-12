/** Quill delta JSON -> plain text (for previews, search, notifications). */
export function deltaToText(body: string): string {
  try {
    const delta = JSON.parse(body) as { ops?: { insert?: unknown }[] };
    return (delta.ops ?? [])
      .map((o) => (typeof o.insert === "string" ? o.insert : o.insert ? "[image]" : ""))
      .join("")
      .trim();
  } catch {
    return body;
  }
}
