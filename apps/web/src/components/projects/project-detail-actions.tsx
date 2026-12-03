import { Button, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { FolderOpen, Pencil } from "lucide-react";

/**
 * 工程详情页抬头右侧的动作位（2026-12-03 T-0092 起单做成一个组件：详情页的路由文件已经三百多行，铁律 8）。
 * 「文档」是次要按钮，看得见这个工程的人都有（设计 10「落点」）；「改显示名」只有创建者和管理员看得到（规格 P-29）。
 * 数据页的入口以后也加在这里，两片各加各的。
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
      {canEdit ? (
        <Button onClick={onEdit}>
          <Pencil />
          改显示名
        </Button>
      ) : null}
    </>
  );
}
