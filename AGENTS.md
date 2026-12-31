# AGENTS.md

## 范围
- `client/`：Electron 桌面客户端（主产品代码）。
- `openxmlhelper/`：.NET 10 Word / Open XML 助手（受限 HTML 渲染、商务模板提取/合并、暗标合规检查）；改动前先阅读 `doc/2-AI开发指南/OpenXmlHelper开发说明.md`。
- `client/vendor/orchestrator/orchestrator.wasm`：专项指南与编排器（外部 Rust 仓库产物）；修改 `CONTENT_MODES`、编排协议或 Agent 工具入参/出参时须同步检查两端。
- `analytics/`：独立 Cloudflare Worker API 与 Dashboard，除埋点采集与聚合外，还承载公告、更新日志、资源、插件、按需依赖、模型信息和许可证等在线服务；改协议时同步检查两端。

## Client
- 开发 `client/` 前及初次对话时，必须先完整阅读 `doc/2-AI开发指南/客户端开发说明.md`，保持框架风格一致。
- 无根目录 `package.json`，客户端命令均先 `cd client`。
- 构建验证：`npm ci` 后 `npm run build`（等价 `tsc --noEmit && vite build`）；无统一 lint/test，但 `client/scripts/` 有一批定向回归脚本。
- 开发启动：`npm run dev`（`predev` 自动准备 `mutool` 并校验 `orchestrator.wasm`，固定 Vite `127.0.0.1:5173 --strictPort` 后启动 Electron）。
- 打包：`npm run dist:win` / `npm run dist:mac`（配置在 `client/package.json` 的 `build` 字段，产物在 `client/release/`），依赖 .NET 10 SDK、首次编译 `mutool` 所需的 C++ 工具链及 `orchestrator.wasm`。
- Main 和 preload 为 CommonJS（`client/electron/**/*.cjs`）；Renderer 为 ESM TypeScript（`client/src/**/*.ts(x)`）。
- Renderer 不直接访问 Node、`fs`、`path`、`ipcRenderer`，仅通过 `window.yibiao`；改 preload API 时同步 `client/src/shared/types/ipc.ts`。
- 新业务 IPC 默认只注册/转发，业务逻辑放 `electron/services/*.cjs`（数据库生命周期装配和现有插件编排除外）。
- Main 侧文件读写显式使用 UTF-8，默认兼容 Windows 中文路径。

## Client 架构
- 主窗口 Renderer 入口：`client/src/main.tsx` -> `AppProviders` -> `WorkspaceDatabaseGate` -> `App` -> `AppShell` / `src/app/AppRouter.tsx`；开发者独立窗口由 `?window=...` 分支挂载。
- 新增菜单页面须同步 `src/shared/types/navigation.ts`、`src/app/menuConfig.ts`、`src/app/AppRouter.tsx`、`src/components/Sidebar.tsx` 图标映射，以及 `analytics/dashboard/public/src/pages/traffic.js` 埋点路由中文名；页面操作条按需复用 `FloatingToolbar`。
- 功能代码放 `src/features/<feature>/`；跨功能运行时放 `src/shared/` 且不反向引用 feature（既有 bridge/type barrel 类型组合除外）。
- Renderer 可复用 Prompt 放 `src/shared/prompts/`，feature 或 Main 后台任务专用 Prompt 与对应 service/task 就近存放；不在组件内硬编码大段 Prompt。
- UI 使用全局 CSS + Radix 基础组件，不用 Tailwind；用户可见文案用中文。提示走 `shared/ui/ToastProvider`（`success`/`error`/`info`），不用 `alert`；确认或长文案用 `AppDialog`。
- 页面根容器保持 `height: 100%`/`min-height: 0`，内部滚动，不依赖 `body` 全局滚动或为 `FloatingToolbar` 额外留白。

## 数据与流程
- 配置存 `userData/user_config.json`，业务工作区存 `userData/workspace/`，结构化权威存储为 `userData/workspace/yibiao.sqlite`。运行时 schema/migration 以 `electron/services/sqliteDatabase.cjs` 为准，改表须同步根目录 `sql/workspace_schema.sql`。
- Renderer 仅用 `localStorage` 存轻量 UI 偏好；草稿、API Key、流程状态与正文均走 Main 存储/IPC。
- 技术方案耗时流程（解析、目录、全局事实、正文、导出等）在 Main 后台持久运行并写入 SQLite Store，页面卸载不取消任务。
- 技术方案目录与正文以 `technical_plan_outline_nodes`（Renderer 对应 `outlineData.outline[*].content`）为权威。`saveOutline()` 的 `reason` 是持久化协议：`replace` 清空旧正文，`edit`/`delete`/`add-*` 仅使受影响节点失效，`sort` 只改顺序和显示编号并保留节点 ID/正文状态；不在 Renderer 复制清理规则。
- 节点 `id` 是稳定 UUID，`number` 按目录树实时计算仅作展示；数据库以 `node_id` 关联、`parent_node_id` 表父子、`sort_order` 表同级顺序，不得从 ID 推算编号或层级。
- 技术方案正文采用受限 HTML；配图支持 AI、HTML、SVG（含 `@antv/infographic` 信息图与矢量工程图），有图模式下 SVG 恒开启作全局兜底，HTML/SVG 由 Main 的 `localImageRenderService.cjs` 本地离线渲染成图并以 `<figure>` 引用。
- `MarkdownRenderer` 默认允许原始 HTML；AI/Agent 生成及外部不可信内容必须显式传 `allowRawHtml={false}`，仅本地可信解析 HTML 或受控官方公告/更新日志按需开启。

## 聚焦验证
- 改 Renderer/TS：`cd client; npm run build`（既有 chunk 体积警告不算失败，以退出码为准）。
- 改 Main/preload：先 `node --check` 对应 `.cjs` 文件再 `npm run build`；涉及窗口/IPC 须 `npm run dev` 手动打开验证。
- 改 `openxmlhelper/`：`dotnet build openxmlhelper\src\OpenXmlHelper\OpenXmlHelper.csproj`（若运行中客户端占用 exe，`-o` 输出到临时目录并设 `YIBIAO_OPENXML_HELPER_DIR` 跑回归验证）。
- 改 SQLite Store、migration 或 native 模块：增跑 `npm run smoke:electron-native`。
- 改编排器协议或核心生成/导出/暗标模块：按 `doc/2-AI开发指南/客户端开发说明.md` 验证清单跑对应 `npm run verify-orchestrator` 或 `client/scripts/check-*.cjs` 回归脚本。
- 改依赖：`cd client; npm audit`。

## 发布
- `.github/workflows/release.yml` 仅在推送 `v*` tag 或手动输入 `tag_name` 时触发，使用 Node 22 + .NET 10 构建并由 `gh release upload` 上传产物。
- 正式发布会用私钥生成构建证明，但尚未接入 Windows/macOS 代码签名；未签名提示是已知约束，不要在普通功能改动中临时绕过。

## Analytics
- Worker / Dashboard 分别在 `analytics\worker`、`analytics\dashboard` 下执行 `npm install`、`npm run dev` 或 `npm run deploy`。
- `analytics/scripts/deploy-if-changed.mjs` 在 CI 下按目录变更部署；强制部署用 `FORCE_DEPLOY=1 npm run deploy`。
- 生产 API Worker 已启用 Workers Paid Plan，不要按免费版 5 个 Cron 上限合并统计或模型同步 Cron。
- 不将 `ACCOUNT_ID`、`ADMIN_TOKEN`、`ANALYTICS_API_TOKEN` 等密钥写入仓库；保留 `keep_vars: true`，不在 `wrangler.jsonc` 增加 `secrets.required`。
- 禁止删除、绕过或弱化任何埋点、统计、Analytics Dashboard 展示和 Worker 聚合逻辑；确需调整须等价保留统计能力并说明影响。

## 必须遵守的原则
- 语义理解与判断交给 Agent，不给文本解析、表格匹配、商务填值等场景堆正则或关键词硬兜底。
- 尽量保持整体编码风格统一；前端组件和样式优先封装、复用现有实现。
- 当用户提出功能异常时，不要猜原因；先真实排查代码和复现链路，按需增加诊断日志，精准定位后再修复。
- 这是一个开源客户端项目，前端后端等所有数据传输层都在用户本地客户端上，Electron Renderer、preload、Main 和内部 IPC 属于用户本机可信边界，不在层级间重复堆叠参数校验，只在用户输入层进行校验，进入软件传输之后，任何层级间不用校验。
- 这是一个开源客户端项目，前端后端等所有数据传输层都在用户本地客户端上，客户不会自己攻击自己，不会恶意使用程序，所以不需要加过多安全性兜底。
- 严格遵守用户命令。额外想法只在 Plan 阶段提出；进入 Build 阶段后仅执行确认方案，如需增加范围必须先向用户确认。
