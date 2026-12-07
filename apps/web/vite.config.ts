import tailwindcss from "@tailwindcss/vite";
import tanstackRouter from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 开发时接口由开发服务器转给后端，页面与接口同源（任务书 §3.4：默认同源反代）。
// API_PROXY 和 WEB_PORT 由仓根的 tools/dev.ts 传进来：它先探端口，再同时拉起前后端。
const apiProxy = process.env.API_PROXY ?? "http://127.0.0.1:4260";
// 数据页的端到端（设计 09「端到端」，2026-12-04 T-0090）：「工程的网页」是一个真的 HTTP 服务（e2e/data-jobs-site.ts，
// 小抄在 Playwright 的工人里起），挂在页面自己的源下的一个子路径——和边缘模板的形状一一对应
// （工程在平台来源下的子路径、/api/ 是平台的）。端口由 e2e/run.ts 探一次经 E2E_PROJECT_PORT 传进来；
// 平时开发不给这个变量，这一条代理就不存在。子路径和 e2e/data-jobs-kit.ts 的 SITE_PATH 是同一个。
const projectSitePort = process.env.E2E_PROJECT_PORT;

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    tanstackRouter({
      routesDirectory: "./src/routes",
      generatedRouteTree: "./src/routeTree.gen.ts",
    }),
  ],
  server: {
    host: "127.0.0.1",
    port: Number(process.env.WEB_PORT ?? 4261),
    strictPort: false,
    proxy: {
      "/api": { target: apiProxy, changeOrigin: false },
      // /git 是 Git 智能协议的入口（克隆与推送，设计 07「页面」，2026-12-03 T-0075）：工程页显示的克隆地址是
      // 页面自己的源加 /git/<短名>.git，开发时页面的源是这台页面服务器，所以也要转给后端。
      // 访问令牌在 Authorization 头里，代理原样透传；请求体和响应都是打包数据，不缓冲。
      "/git": { target: apiProxy, changeOrigin: false },
      // /preview 是服务端开发预览中继的同源 HTTP 与 WebSocket 入口（规格 PR-19，2026-12-07）：
      // 开启 ws: true 透传 WebSocket 升级握手，保持同源 Host（changeOrigin: false）。
      "/preview": { target: apiProxy, changeOrigin: false, ws: true },
      ...(projectSitePort === undefined
        ? {}
        : {
            "/apps/e2e-project": {
              target: `http://127.0.0.1:${projectSitePort}`,
              changeOrigin: false,
            },
          }),
    },
  },
  build: {
    // 国企桌面的浏览器内核往往比 Chrome 旧。先按较旧的内核打包，等「麒麟加国产浏览器」的
    // 冒烟做了再按实测调整（决策记录 0001）。
    target: "chrome120",
    sourcemap: false,
    // 主包的提示线对齐到 600 kB（2026-11-30 T-0043，第 5 片审查移交项 6，编排者定的预算线）：第 5 片收口时
    // 主包 500.49 kB（gzip 153.89），压过了 Vite 缺省的 500 kB 提示线，每次构建都响一声却不是真越线。
    // 现在不做路由拆分（gzip 才 154 kB）；真长过 600 kB 时提示再出现，那时再按路由懒加载。
    chunkSizeWarningLimit: 600,
  },
});
