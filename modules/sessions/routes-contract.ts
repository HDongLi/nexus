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

/** 契约文档需要的全部内容：十九条声明（规格表的十八条路由 + SSE 流），访问级别各自带着。 */
export const sessionsContract = {
  name: "sessions",
  routes: [
    listAssistantsRoute,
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
