import { Button, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { Database, FolderOpen, Pencil, Users } from "lucide-react";

/**
 * 工程详情页抬头右侧的动作位（2026-12-03 T-0092；2026-12-10 T-0116 设计 2A §8.1.2）：
 * - 「文档」「数据」是次要按钮，看得见这个工程的人都有；
 * - 「协作与权限」与「改显示名」仅系统管理员与本工程管理员可见；
 * - 普通协作者（`role = 'editor'`）只读展示「协作者」身份徽标。
 */
export function ProjectDetailActions({
  projectId,
  canEdit,
  canManageTeam = false,
  isCollaboratorOnly = false,
  onOpenTeam,
  onEdit,
}: {
  projectId: string;
  canEdit: boolean;
  canManageTeam?: boolean;
  isCollaboratorOnly?: boolean;
  onOpenTeam?: () => void;
  onEdit: () => void;
}) {
  return (
    <>
      {isCollaboratorOnly ? <StatusBadge tone="neutral">协作者</StatusBadge> : null}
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
      {canManageTeam && onOpenTeam !== undefined ? (
        <Button variant="secondary" onClick={onOpenTeam}>
          <Users />
          协作与权限
        </Button>
      ) : null}
      {canEdit ? (
        <Button onClick={onEdit}>
          <Pencil />
          改显示名
        </Button>
      ) : null}
    </>
  );
}
