/* eslint-disable @next/next/no-img-element */
import { smallPicture } from "@/lib/picture";
import { Dialog, DialogContent, DialogTrigger } from "./ui/dialog";

interface ThumbnailProps {
  url: string | null | undefined;
}

const Picture = ({ src }: { src: string }) => (
  <img src={src} alt="Message Image" className="size-full rounded-md object-cover" />
);

// An image attachment: a capped preview that opens full-size in a lightbox.
export const Thumbnail = ({ url }: ThumbnailProps) =>
  url ? (
    <Dialog>
      <DialogTrigger>
        <div className="relative my-2 max-w-[350px] cursor-zoom-in overflow-hidden rounded-lg border">
          <Picture src={smallPicture(url, 720)} />
        </div>
      </DialogTrigger>
      <DialogContent className="max-w-[650px] border-none bg-transparent p-0 shadow-none">
        <Picture src={url} />
      </DialogContent>
    </Dialog>
  ) : null;
