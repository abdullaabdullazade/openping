import { useState } from "react";
import { MdOutlineAddReaction } from "react-icons/md";
import { cn } from "@/lib/utils";
import { Doc, Id } from "@/lib/backend/types";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { customName, useCustomEmoji } from "@/features/emoji/custom-emoji";
import { EmojiPopover } from "./emoji-popover";
import { Hint } from "./hint";

/** Pops (Slack-style) when the count changes or the chip is new — not on first render. */
function usePop(count: number, isNew: boolean) {
  const [seen, setSeen] = useState(count);
  const [pop, setPop] = useState(isNew);
  if (count !== seen) {
    setSeen(count);
    setPop(true);
  }
  return { pop, done: () => setPop(false) };
}

/** a reaction's emoji: native, or a workspace custom emoji (":name:") */
const EmojiGlyph = ({ value }: { value: string }) => {
  const emoji = useCustomEmoji(useWorkspaceId());
  const name = customName(value);
  const url = name ? emoji[name] : undefined;
  // eslint-disable-next-line @next/next/no-img-element
  if (url) return <img src={url} alt={value} className="size-4 object-contain" draggable={false} />;
  return <span className="text-[15px] leading-none">{value}</span>;
};

const Chip = ({
  value,
  count,
  mine,
  isNew,
  onClick,
  className,
  ...rest
}: {
  value: string;
  count: number;
  mine: boolean;
  isNew: boolean;
  onClick: () => void;
} & Omit<React.ComponentProps<"button">, "value" | "onClick">) => {
  const { pop, done } = usePop(count, isNew);
  // ...rest carries the tooltip trigger's ref + pointer handlers (Hint uses asChild)
  return (
    <button
      {...rest}
      onClick={onClick}
      onAnimationEnd={done}
      className={cn(
        "h-6 px-1.5 rounded-full border flex items-center gap-x-1 text-[13px]",
        mine
          ? "bg-[#e8f5fa] border-[#1d9bd1] hover:bg-[#dcf0f8]"
          : "bg-[#f8f8f8] border-transparent hover:border-[#868686] hover:bg-white",
        pop && "os-pop",
        className
      )}
    >
      <EmojiGlyph value={value} />
      <span className={cn("text-[11px] font-bold", mine ? "text-[#1264a3]" : "text-[#616061]")}>{count}</span>
    </button>
  );
};

type ReactionSummary = Omit<Doc<"reactions">, "memberId"> & { count: number; memberIds: Id<"members">[] };

interface ReactionsProps {
  data: Array<ReactionSummary>;
  onChange: (value: string) => void;
}

// The chips under a message, plus the hover-only "add reaction" button.
export const Reactions = ({ data, onChange }: ReactionsProps) => {
  const workspaceId = useWorkspaceId();
  const meId = useCurrentMember({ workspaceId }).data?._id;
  const { data: members } = useGetMembers({ workspaceId });
  // Slack: "Aysel Məmmədova, Nigar and you reacted with 👀"
  const who = (ids: Id<"members">[]) => {
    const names = ids
      .filter((id) => id !== meId)
      .map((id) => members?.find((m) => m._id === id)?.user.name ?? "Someone");
    if (ids.includes(meId!)) names.push("you");
    const shown = names.length > 6 ? [...names.slice(0, 5), `${names.length - 5} others`] : names;
    const list = shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0];
    return list.charAt(0).toUpperCase() + list.slice(1);
  };
  // reactions present on first render don't animate; ones added later do
  const [initial] = useState(() => new Set(data.map((r) => r._id)));
  if (!meId || !data.length) return null;

  return (
    <div className="my-1 flex items-center gap-1">
      {data.map((r) => (
        <Hint key={r._id} label={`${who(r.memberIds)} reacted with ${r.value}`}>
          <Chip
            value={r.value}
            count={r.count}
            mine={r.memberIds.includes(meId)}
            isNew={!initial.has(r._id)}
            onClick={() => onChange(r.value)}
          />
        </Hint>
      ))}
      <EmojiPopover hint="Add Reaction" onEmojiSelect={({ native }) => onChange(native)}>
        <button
          aria-label="Add reaction"
          className="flex h-6 items-center rounded-full border border-transparent bg-[#f8f8f8] px-1.5 text-[#616061] opacity-0 hover:border-[#868686] hover:bg-white group-hover:opacity-100"
        >
          <MdOutlineAddReaction className="size-4" />
        </button>
      </EmojiPopover>
    </div>
  );
};
