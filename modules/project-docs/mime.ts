/**
 * 按文件名猜类型（设计 10「MIME 类型」，2026-12-03 T-0091）：一张几十项的小表，按文件名的扩展名（小写）查，
 * 查不出是 application/octet-stream；文件夹是空串。不引入依赖——这里的类型只是给人看和给下载的 Content-Type，
 * 猜错了的代价是浏览器存文件的名字和图标，不是安全问题（下载一律 attachment）。
 */
const BY_EXTENSION: Record<string, string> = {
  // 文本与文档
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".ndjson": "application/x-ndjson",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "text/plain",
  ".ini": "text/plain",
  ".conf": "text/plain",
  ".log": "text/plain",
  ".env": "text/plain",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  // 图片
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  // 压缩包
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".bz2": "application/x-bzip2",
  ".xz": "application/x-xz",
  ".zst": "application/zstd",
  // 音视频
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  // 几种代码和配置
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".jsx": "text/plain",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
  ".sql": "application/sql",
  ".ps1": "text/plain",
  ".bat": "text/plain",
  ".java": "text/plain",
  ".go": "text/plain",
  ".rs": "text/plain",
  ".c": "text/plain",
  ".h": "text/plain",
};

export const OCTET_STREAM = "application/octet-stream";

/** 文件名的扩展名（小写，带点）；没有扩展名是空串。`.env` 这种点在第一个字符的不算扩展名。 */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot).toLowerCase();
}

/** 按文件名猜类型：查不出是 application/octet-stream（规格「几样形状」的 mimeType）。 */
export function mimeTypeOf(name: string): string {
  return BY_EXTENSION[extensionOf(name)] ?? OCTET_STREAM;
}
