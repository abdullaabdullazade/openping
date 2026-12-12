import { format } from "date-fns";
import { Hash, Lock } from "lucide-react";

interface ChannelHeroProps {
  name: string;
  creationTime: number;
  isPrivate?: boolean;
  description?: string;
  creator?: string;
}

// The intro Slack shows at the very top of a channel's history.
export const ChannelHero = ({ name, creationTime, isPrivate, description, creator }: ChannelHeroProps) => {
  const Icon = isPrivate ? Lock : Hash;
  return (
    <div className="mx-5 mb-4 mt-[88px]">
      <p className="mb-2 flex items-center gap-1 text-[28px] font-black text-[#1d1c1d]">
        <Icon className="size-6" strokeWidth={2.5} /> {name}
      </p>
      <p className="mb-1 text-[15px] text-[#1d1c1d]">
        {creator ? <strong className="text-[#1264a3]">@{creator}</strong> : "Someone"} created this{" "}
        {isPrivate ? "private " : ""}channel on {format(creationTime, "MMMM do")}. This is the very beginning of the{" "}
        <strong>
          {isPrivate ? "🔒" : "#"} {name}
        </strong>{" "}
        channel.
      </p>
      {description && <p className="text-[15px] text-[#616061]">{description}</p>}
    </div>
  );
};
