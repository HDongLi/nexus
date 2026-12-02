import {
  archiveSessionRoute,
  createSessionRoute,
  getSessionRoute,
  interruptSessionRoute,
  listAssistantsRoute,
  listSessionsRoute,
  overviewRoute,
  sendMessageRoute,
  startSessionRoute,
  stopSessionRoute,
  streamSessionRoute,
  transcriptRoute,
  uploadAttachmentRoute,
} from "./routes-core.ts";
import {
  createSandboxRoute,
  discardSandboxRoute,
  listSandboxesRoute,
  mergeSandboxRoute,
} from "./routes-sandbox.ts";
import { createReceiptRoute, listReceiptsRoute } from "./routes-receipts.ts";
import {
  createAssistantRoute,
  deleteAssistantRoute,
  listAssistantConfigsRoute,
  probeAssistantRoute,
  updateAssistantRoute,
} from "./routes-assistants.ts";

/**
 * 契约文档需要的全部内容：二十四条声明（规格表的十八条路由 + SSE 流 + 助手管理五条，设计 04b 2026-12-02 T-0067），
 * 访问级别各自带着。
 */
export const sessionsContract = {
  name: "sessions",
  routes: [
    listAssistantsRoute,
    listAssistantConfigsRoute,
    createAssistantRoute,
    updateAssistantRoute,
    deleteAssistantRoute,
    probeAssistantRoute,
    overviewRoute,
    listSessionsRoute,
    createSessionRoute,
    getSessionRoute,
    startSessionRoute,
    stopSessionRoute,
    archiveSessionRoute,
    interruptSessionRoute,
    sendMessageRoute,
    transcriptRoute,
    uploadAttachmentRoute,
    streamSessionRoute,
    createSandboxRoute,
    listSandboxesRoute,
    mergeSandboxRoute,
    discardSandboxRoute,
    createReceiptRoute,
    listReceiptsRoute,
  ],
} as const;
