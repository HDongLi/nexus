import { Button, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { uploadPercent, type UploadChoice, type UploadItem } from "../../lib/project-docs.ts";
import { formatSize } from "../../lib/sessions.ts";

/**
 * 上传清单（设计 10「上传清单」，规格 PD-49、PD-51 到 PD-53、PD-55，2026-12-03 T-0092）：一行一个文件——
 * 相对路径、进度（已确认的百分比和「已传 x / 共 y」）、状态。重名的行给三个按钮；待选的多于一行时顶上多一行「全部…」。
 * 失败常显不消失。清单空时不画（父组件决定）。
 */
export function UploadList({
  items,
  onChoose,
  onChooseAll,
}: {
  items: readonly UploadItem[];
  onChoose: (id: string, choice: UploadChoice) => void;
  onChooseAll: (choice: UploadChoice) => void;
}) {
  const waiting = items.filter((item) => item.status === "waiting").length;
  return (
    <div className="space-y-2" aria-label="上传清单">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">上传清单</h3>
        {waiting > 1 ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ink-2">{waiting} 行待选</span>
            <Button variant="secondary" size="sm" onClick={() => onChooseAll("overwrite")}>
              全部覆盖
            </Button>
            <Button variant="secondary" size="sm" onClick={() => onChooseAll("keep")}>
              全部保留两者
            </Button>
            <Button variant="secondary" size="sm" onClick={() => onChooseAll("skip")}>
              全部跳过
            </Button>
          </div>
        ) : null}
      </div>
      <ul className="space-y-1">
        {items.map((item) => (
          <UploadRow key={item.id} item={item} onChoose={onChoose} />
        ))}
      </ul>
    </div>
  );
}

function UploadRow({
  item,
  onChoose,
}: {
  item: UploadItem;
  onChoose: (id: string, choice: UploadChoice) => void;
}) {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-control px-2 py-1.5">
      <span className="min-w-0 flex-1 truncate font-mono text-ui" title={item.path}>
        {item.path}
      </span>
      <UploadStatus item={item} onChoose={onChoose} />
      {item.failure !== null ? (
        <p role="alert" className="w-full text-destructive">
          {item.failure.title}。{item.failure.detail}
          {item.failure.requestId !== undefined ? ` 请求号 ${item.failure.requestId}` : ""}
        </p>
      ) : null}
      {item.note !== "" ? <p className="w-full text-ink-2">{item.note}</p> : null}
    </li>
  );
}

function UploadStatus({
  item,
  onChoose,
}: {
  item: UploadItem;
  onChoose: (id: string, choice: UploadChoice) => void;
}) {
  switch (item.status) {
    case "queued":
      return <StatusBadge tone="neutral">排队中</StatusBadge>;
    case "uploading":
      // 在传的那一片给一个活动指示（轻微脉动的圆点）；片内不画字节级的进度（设计 10「进度」）。
      return (
        <span className="flex items-center gap-2 tabular-nums text-ink-2">
          <span
            aria-hidden="true"
            className="flex size-4 shrink-0 items-center justify-center motion-reduce:animate-none animate-pulse-soft"
          >
            <span className="size-2.5 rounded-full bg-primary" />
          </span>
          <span>
            已传 {uploadPercent(item)}% · {formatSize(item.sent)} / {formatSize(item.size)}
          </span>
          {item.retry > 0 ? <span className="text-warning">第 {item.retry} 次重试</span> : null}
        </span>
      );
    case "waiting":
      return (
        <span className="flex flex-wrap items-center gap-2" aria-busy={item.probing}>
          <StatusBadge tone="warn">已存在（盘上 {formatSize(item.existing)}）</StatusBadge>
          {/* 保留两者正在逐个找空名字：这期间三个按钮点不动，队列也不受理别的选择（2026-12-04 独立审查 D-02）。 */}
          {item.probing ? <span className="text-ink-2">正在找空名字…</span> : null}
          <Button
            variant="secondary"
            size="sm"
            disabled={item.probing}
            onClick={() => onChoose(item.id, "overwrite")}
          >
            覆盖
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={item.probing}
            onClick={() => onChoose(item.id, "keep")}
          >
            保留两者
          </Button>
          <button
            type="button"
            className={buttonClass({ variant: "ghost", size: "sm" })}
            disabled={item.probing}
            onClick={() => onChoose(item.id, "skip")}
          >
            跳过
          </button>
        </span>
      );
    case "skipped":
      return <StatusBadge tone="neutral">已存在，跳过</StatusBadge>;
    case "done":
      return <StatusBadge tone="ok">完成 · {formatSize(item.size)}</StatusBadge>;
    case "failed":
      return <StatusBadge tone="fail">失败</StatusBadge>;
  }
}
