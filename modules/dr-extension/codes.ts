/** 异地容灾扩展模块专属错误码（规格 docs/spec/dr-extension.md）。 */
export const drExtensionErrorCodes = {
  alreadyRunning: "dr_already_running",
  noArtifacts: "dr_no_artifacts",
} as const;

export type DrExtensionErrorCode =
  (typeof drExtensionErrorCodes)[keyof typeof drExtensionErrorCodes];
