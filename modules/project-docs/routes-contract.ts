import {
  copyDocEntryRoute,
  createDocDirectoryRoute,
  createDocFileRoute,
  deleteDocEntryRoute,
  downloadDocFileRoute,
  listDocEntriesRoute,
  listDocFoldersRoute,
  moveDocEntryRoute,
  readDocContentRoute,
  readDocLocationRoute,
  renameDocEntryRoute,
  searchDocEntriesRoute,
  writeDocContentRoute,
} from "./routes.ts";
import {
  appendDocUploadChunkRoute,
  beginDocUploadRoute,
  failDocUploadRoute,
  finishDocUploadRoute,
  probeDocUploadRoute,
} from "./upload-routes.ts";

/** 契约文档需要的全部内容：十八条声明（浏览与管理十三条、上传五条），访问级别各自带着。只有声明，不碰数据库。 */
export const projectDocsContract = {
  name: "project-docs",
  routes: [
    listDocEntriesRoute,
    listDocFoldersRoute,
    createDocDirectoryRoute,
    createDocFileRoute,
    renameDocEntryRoute,
    copyDocEntryRoute,
    moveDocEntryRoute,
    deleteDocEntryRoute,
    downloadDocFileRoute,
    readDocContentRoute,
    writeDocContentRoute,
    searchDocEntriesRoute,
    readDocLocationRoute,
    probeDocUploadRoute,
    beginDocUploadRoute,
    appendDocUploadChunkRoute,
    finishDocUploadRoute,
    failDocUploadRoute,
  ],
} as const;
