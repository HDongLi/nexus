import { Notice, Panel } from "@nexus/ui-kit";
import { HardDrive } from "lucide-react";

/**
 * 生产管理台「备份运维」槽位（AP-14；设计 P2「生产管理台页」§2.3，2026-12-07 W2-P2-FE）。
 * 留给后续 Slice P3 前端卡（W2-P3-FE）直接替换或挂载真实的备份状态摘要、新鲜度告警、
 * 最近失败记录与「立即备份」触发控制。
 */
export function ProdBackupSlot() {
  return (
    <Panel title="备份运维" icon={<HardDrive />} aria-label="备份运维">
      <Notice tone="info" title="备份运维面板待接入">
        生产数据与平台配置备份状态、新鲜度告警、最近备份记录及「立即备份」触发控制将由备份运维切片接入此区域。
      </Notice>
    </Panel>
  );
}
