// Slack shows grey placeholder rows (not a spinner) while a conversation loads.
const ROWS = [
  [38, 72],
  [24, 55, 40],
  [30, 80],
  [45, 62],
  [20, 48, 66],
];

export const MessagesSkeleton = () => (
  <div className="flex h-full flex-1 flex-col justify-end gap-6 px-5 pb-36" aria-busy="true" aria-label="Loading messages">
    {ROWS.map((lines, i) => (
      <div key={i} className="flex gap-2">
        <div className="os-skeleton size-9 shrink-0 rounded-md" />
        <div className="flex flex-1 flex-col gap-2 pt-0.5">
          <div className="os-skeleton h-3.5" style={{ width: `${lines[0] / 2 + 10}%`, maxWidth: 220 }} />
          {lines.slice(1).map((w, j) => (
            <div key={j} className="os-skeleton h-3" style={{ width: `${w}%` }} />
          ))}
        </div>
      </div>
    ))}
  </div>
);
