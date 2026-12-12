"use client";

// Workspace shell: top toolbar, left rail, resizable channel sidebar | page |
// optional right panel (thread or profile, driven by the URL via usePanel).

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Loader } from "lucide-react";

import { KeyboardShortcuts } from "@/components/keyboard-shortcuts";
import { ReportTimezone } from "@/components/local-time";
import { TabTitle } from "@/components/tab-title";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { UpdateBanner } from "@/components/update-banner";
import { MfaGate } from "@/features/auth/components/mfa";
import { AnnouncementBanner } from "@/features/governance/announcement-banner";
import { TermsGate } from "@/features/governance/terms-gate";
import { IncomingCall } from "@/features/huddle/incoming-call";
import { Profile } from "@/features/members/components/profile";
import { Threads } from "@/features/messages/components/thread";
import { usePanel } from "@/hooks/use-panel";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import type { Id } from "@/lib/backend/types";

import Sidebar from "./sidebar";
import Toolbar from "./toolbar";
import WorkspaceSidebar from "./workspace-sidebar";

interface WorkSpaceIdLayoutProps {
  children: ReactNode;
}

/** Right-hand panel: a thread wins over a profile if both are in the URL. */
const SidePanel = () => {
  const { parentMessageId, profileMemberId, onClose } = usePanel();
  if (parentMessageId) return <Threads messageId={parentMessageId as Id<"messages">} onClose={onClose} />;
  if (profileMemberId) return <Profile memberId={profileMemberId as Id<"members">} onClose={onClose} />;
  return (
    <div className="flex h-full items-center justify-center">
      <Loader className="size-5 animate-spin text-muted-foreground" />
    </div>
  );
};

const Layout = ({ children }: WorkSpaceIdLayoutProps) => {
  const workspaceId = useWorkspaceId();
  const { parentMessageId, profileMemberId } = usePanel();
  const panelOpen = !!(parentMessageId || profileMemberId);
  // the admin console is a full-width page of its own (no channel list)
  const isAdmin = usePathname().split("/")[3] === "admin";

  return (
    <MfaGate workspaceId={workspaceId}>
      <TermsGate workspaceId={workspaceId}>
      <div className="flex h-screen flex-col">
        <KeyboardShortcuts workspaceId={workspaceId} />
        <TabTitle workspaceId={workspaceId} />
        <IncomingCall workspaceId={workspaceId} />
        <ReportTimezone />
        <UpdateBanner />
        <AnnouncementBanner workspaceId={workspaceId} />
        <Toolbar />
        <div className="flex min-h-0 flex-1">
          <Sidebar />
          {/* autoSave key kept as-is so saved panel sizes survive */}
          <ResizablePanelGroup direction="horizontal" autoSave="sc-workpace-layout">
            {!isAdmin && (
              <>
                <ResizablePanel id="channels" order={1} defaultSize={20} minSize={11} className="bg-[#5e2c5f]">
                  <WorkspaceSidebar />
                </ResizablePanel>
                <ResizableHandle withHandle />
              </>
            )}
            <ResizablePanel id="main" order={2} defaultSize={80} minSize={20}>
              {children}
            </ResizablePanel>
            {panelOpen && (
              <>
                <ResizableHandle withHandle />
                <ResizablePanel id="side" order={3} defaultSize={29} minSize={20}>
                  <SidePanel />
                </ResizablePanel>
              </>
            )}
          </ResizablePanelGroup>
        </div>
      </div>
      </TermsGate>
    </MfaGate>
  );
};

export default Layout;
