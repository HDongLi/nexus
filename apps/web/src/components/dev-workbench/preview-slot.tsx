import { PreviewPanel } from "../preview-relay/preview-panel.tsx";

export interface PreviewSlotProps {
  projectId: string;
  projectSlug: string;
}

/** D2 服务端开发预览接入槽位（DW-16、PR-20，2026-12-07）。 */
export function PreviewSlot({ projectId, projectSlug }: PreviewSlotProps) {
  return <PreviewPanel projectId={projectId} projectSlug={projectSlug} />;
}
