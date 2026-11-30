// 演示工程的内容（T-0057，2026-11-30）。首次启动时灌进一个新工程，推到它的裸仓里。
// 部署声明要在假服务器和一台只有 python3 的普通 Linux 上都跑得起来：启动命令只用到 Python 自带的小服务器，
// 不装依赖、不构建；健康检查读 site/health.json 的 version。平台在服务器的发布目录里跑这条命令（用户级 systemd 服务）。
// 这里只有常量和纯函数，不碰网络、不碰 git。

export const DEMO_SLUG = "demo-site";
export const DEMO_DISPLAY_NAME = "演示工程";
export const DEMO_VERSION = "1.0.0";
/** 演示页在服务器上听的端口（只听回环，外面由服务器自己的入口转发）。 */
export const DEMO_PORT = 18080;

/** 部署声明，随提交走，平台从要发的那个提交里读它（规格 RL-26）。 */
export const DEMO_DECLARATION = {
  start: `python3 -m http.server ${String(DEMO_PORT)} --bind 127.0.0.1 --directory site`,
  port: DEMO_PORT,
  healthPath: "/health.json",
} as const;

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>演示工程</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
         background: linear-gradient(135deg, #eef2ff 0%, #f8fafc 50%, #ecfeff 100%); color: #0f172a; }
  main { max-width: 34rem; margin: 2rem; padding: 2.5rem 2.75rem; background: #fff; border-radius: 1rem;
         box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08); }
  h1 { margin: 0 0 0.5rem; font-size: 1.75rem; }
  .version { display: inline-block; margin: 0 0 1.25rem; padding: 0.25rem 0.75rem; border-radius: 999px;
             background: #eef2ff; color: #3730a3; font-weight: 600; }
  p { line-height: 1.7; margin: 0.5rem 0; }
  code { background: #f1f5f9; padding: 0.1rem 0.4rem; border-radius: 0.3rem; font-size: 0.9em; }
</style>
</head>
<body>
<main>
  <h1>演示工程</h1>
  <!-- 改版本号：改下面这一处，再改 site/health.json 里的 version，两处要一样。 -->
  <span class="version">版本 ${DEMO_VERSION}</span>
  <p>这是 nexus 试用版自带的一个小工程：一页静态页，发布到服务器上以后由 Python 自带的小服务器端出来。</p>
  <p>发布、看进度、回退，都在 nexus 的「服务器」页上做。怎么再发一版，看仓库里的 <code>README.md</code>。</p>
</main>
</body>
</html>
`;

const HEALTH_JSON = `{"version":"${DEMO_VERSION}"}\n`;

const README = `# 演示工程

这是 nexus 试用版第一次启动时自动建好的演示工程：一页静态页，发布到服务器上以后用 Python 自带的小服务器端出来。

## 里面有什么

- \`nexus.deploy.json\`：部署声明。平台照它启动工程（\`start\`）、探健康（\`healthPath\`），从要发的那个提交里读。
- \`site/index.html\`：页面本身，上面写着版本号。
- \`site/health.json\`：健康检查读它，内容是 \`{"version":"${DEMO_VERSION}"}\`。平台把这里的版本显示成「运行的版本」。

## 怎么再发一版

1. 改 \`site/index.html\` 里的版本号（搜「版本」两个字，有一处）。
2. 改 \`site/health.json\` 里的 \`version\`，两处写成一样的。
3. 提交到 \`main\` 分支。
4. 回 nexus 的「服务器」页：这个工程那一行会亮「待发布」。点「发布」，再点「确认发布」，进度区会走完七步。
5. 发成以后打开页面，看到新的版本号。想回到上一版：点「回退」，再点「确认回退」。

服务器上要有 python3；别的什么都不用装。
`;

/** 演示工程的全部文件：路径到内容。平台建仓时的三个初始文件里只换 README，AGENTS.md 和 .gitignore 不动。 */
export function demoFiles(): Record<string, string> {
  return {
    "nexus.deploy.json": `${JSON.stringify(DEMO_DECLARATION)}\n`,
    "site/index.html": INDEX_HTML,
    "site/health.json": HEALTH_JSON,
    "README.md": README,
  };
}

/** 两个演示用户组（名字你定）：一个给管平台的人，一个给做演示工程的人。 */
export const DEMO_GROUPS = { platform: "平台组", project: "演示项目组" } as const;
