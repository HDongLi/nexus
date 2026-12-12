import { createFileRoute, redirect } from "@tanstack/react-router";
import { faceModeQuery } from "../lib/face-mode.ts";

/**
 * 根路径 `/` 纯确定性分流（AP-12 / R161；2026-12-12 T-0131 设计 §1.2.1）：
 * - `faceMode === "dev"`：`replace` 重定向至开发者工作台 `/dev`；
 * - `faceMode === "all"` 与 `"prod"`：统一 `replace` 重定向至应用门户总入口 `/apps`。
 */
export const Route = createFileRoute("/")({
  beforeLoad: async ({ context }) => {
    const mode = await context.queryClient.ensureQueryData(faceModeQuery);
    if (mode === "dev") {
      throw redirect({ to: "/dev", replace: true });
    }
    throw redirect({ to: "/apps", replace: true });
  },
  component: () => null,
});
