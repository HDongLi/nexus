/** 备份模块新增的错误码（规格 BK-05；设计 P3「契约」）。 */
export const backupErrorCodes = {
  alreadyRunning: "backup_already_running",
} as const;

export type BackupErrorCode = (typeof backupErrorCodes)[keyof typeof backupErrorCodes];
