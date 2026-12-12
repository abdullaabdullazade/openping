"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { setNotifyHandler, type NotifyEvent } from "@/lib/backend/remote";
import { playNotificationSound } from "@/lib/sound";

type TauriNotification = {
  isPermissionGranted: () => Promise<boolean>;
  requestPermission: () => Promise<string>;
  sendNotification: (o: { title: string; body: string; silent?: boolean }) => void;
};
type TauriGlobal = {
  notification?: TauriNotification;
  window?: { getCurrentWindow: () => { requestUserAttention: (t: number) => Promise<void> } };
};
const tauri = () => (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;

export async function nativeNotify(n: NotifyEvent, open: () => void) {
  const t = tauri();
  if (t?.notification) {
    let ok = await t.notification.isPermissionGranted();
    if (!ok) ok = (await t.notification.requestPermission()) === "granted";
    // our own sound plays instead of the Windows toast chime
    if (ok) t.notification.sendNotification({ title: n.title, body: n.body, silent: true });
    await t.window?.getCurrentWindow().requestUserAttention(2).catch(() => {}); // flash taskbar
    return;
  }
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const note = new Notification(n.title, { body: n.body, tag: n.url, silent: true });
  note.onclick = () => {
    window.focus();
    open();
    note.close();
  };
}

/** Shows notifications for DMs, @mentions and thread replies. */
export function Notifications() {
  const router = useRouter();

  useEffect(() => {
    setNotifyHandler((n) => {
      const open = () => router.push(n.url);
      const here = `${location.pathname}${location.search}` === n.url;
      if (document.hasFocus()) {
        // looking right at it: Slack stays quiet
        if (here) return;
        playNotificationSound();
        toast(n.title, { description: n.body, action: { label: "Open", onClick: open } });
        return;
      }
      playNotificationSound();
      void nativeNotify(n, open);
    });

    // browsers only allow the permission prompt after a user action
    const ask = () => {
      if (typeof Notification !== "undefined" && Notification.permission === "default" && !tauri()) {
        void Notification.requestPermission();
      }
    };
    document.addEventListener("click", ask, { once: true });
    return () => {
      setNotifyHandler(null);
      document.removeEventListener("click", ask);
    };
  }, [router]);

  return null;
}
