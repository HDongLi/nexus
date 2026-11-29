import {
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

/** 契约文档需要的全部内容：十八条声明（十七条路由 + SSE 流），访问级别各自带着。 */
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
