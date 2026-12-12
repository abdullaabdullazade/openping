import type { Metadata } from "next";
import type { ReactNode } from "react";

// The recorder's Chrome must not offer to translate the page into the video.
export const metadata: Metadata = { title: "Huddle recording", other: { google: "notranslate" } };

export default function RecordingLayout({ children }: { children: ReactNode }) {
  return (
    <div translate="no" className="notranslate">
      {children}
    </div>
  );
}
