import { Panel } from "@nexus/ui-kit";
import { Database } from "lucide-react";
import { authorityLine, projectTitleOf, type ProjectData } from "../../lib/data-map.ts";
import { LocationBlock } from "./location-block.tsx";

export interface ProjectCardProps {
  project: ProjectData;
}

/**
 * 数据地图里一个工程的卡（设计 13「数据地图页」，规格 DM-21、DM-61，2026-12-06 T-0098）。
 * 抬头是工程显示名（空则短名）和权威库那一句；卡里每个看得见的落点一块，没有落点不报错也不藏工程。
 */
export function ProjectCard({ project }: ProjectCardProps) {
  const title = projectTitleOf(project);
  const authority = authorityLine(project);

  return (
    <Panel
      title={title}
      icon={<Database />}
      aria-label={title}
      actions={<span className="text-caption text-ink-2">{authority}</span>}
    >
      {project.locations.length > 0 ? (
        <ul className="space-y-3" aria-label={`${title}的落点`}>
          {project.locations.map((location) => (
            <LocationBlock key={location.bindingId} location={location} />
          ))}
        </ul>
      ) : (
        <p className="text-ink-2">{authority}</p>
      )}
    </Panel>
  );
}
