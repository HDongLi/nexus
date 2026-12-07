export interface PreviewSlotProps {
  projectId: string;
  projectSlug: string;
}

/** D2 服务端预览接入槽位（DW-16）；D1 阶段为空渲染、零请求。 */
export function PreviewSlot(_props: PreviewSlotProps) {
  return null;
}
