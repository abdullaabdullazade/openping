"use client";

import { PageShell } from "@/components/feed/page-shell";
import { FilesGrid } from "@/components/feed/files-grid";
import { useWorkspaceId } from "@/hooks/use-workspace-id";

const FilesPage = () => {
  const workspaceId = useWorkspaceId();
  return (
    <PageShell title="Files">
      <FilesGrid workspaceId={workspaceId} />
    </PageShell>
  );
};

export default FilesPage;
