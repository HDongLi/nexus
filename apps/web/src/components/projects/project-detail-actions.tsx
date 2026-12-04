import { Button, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { Database, FolderOpen, Pencil } from "lucide-react";

/**
 * 工程详情页抬头右侧的动作位（2026-12-03 T-0092 起单做成一个组件：详情页的路由文件已经三百多行，铁律 8）。
 * 「文档」「数据」是次要按钮，看得见这个工程的人都有（设计 10、设计 09 的「落点」）；「改显示名」只有创建者和管理员看得到（规格 P-29）。
 */
export function ProjectDetailActions({
  projectId,
  canEdit,
  onEdit,
}: {
  projectId: string;
  canEdit: boolean;
  onEdit: () => void;
}) {
  return (
    <>
      <Link
        to="/projects/$projectId/docs"
        params={{ projectId }}
        className={buttonClass({ variant: "secondary" })}
      >
        <FolderOpen />
        文档
      </Link>
      <Link
        to="/projects/$projectId/data"
        params={{ projectId }}
        className={buttonClass({ variant: "secondary" })}
      >
        <Database />
        数据
      </Link>
      {canEdit ? (
        <Button onClick={onEdit}>
          <Pencil />
          改显示名
        </Button>
      ) : null}
    </>
  );
}
