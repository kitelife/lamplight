# 青灯伴读：整体设计实现评审与改进清单

> 本文档记录一次从多个维度对应用设计实现的整体评审，以及后续落地进度。
> 评审日期：2026-12-21。已完成项带验收证据，未完成项按优先级和验收标准列出。

## 摘要

整体架构（Go 服务 + mygo 单 WebView + React）分层清晰：Go 服务职责单一、
注释充分；Session 使用 SQLite 并支持旧数据迁移；Markdown 渲染有落盘缓存；
EPUB 解压有目录数和字节数上限；前端将 html-view / results-panel / markdown
渲染链路拆分为独立模块。

问题主要集中在以下几层：

1. 安全边界：本地目录暴露、页面 sanitizer、iframe 沙箱回退。
2. 数据规模：历史与结果无上限、整块 JSON 写入、Schema 无版本迁移。
3. 抓取可靠性：JS 页面判定粗糙、渲染失败静默回退。
4. 任务生命周期：LLM 请求无法取消/重试、追问上下文无预算。
5. 前端结构：`app.tsx` 单文件过大、流式更新粒度过粗、双 sanitizer 规则。
6. 测试与发布：前端无单测、发布未签名公证。

---

## 一、已完成：安全加固（P0）

对应评审第 1 项，已全部落地并有回归测试。

- [x] **本地资源改为按页面/静态引用白名单放行**（`internal/app/local.go`）
  - 本地 HTML 仅放行页面自身，以及 HTML、内联样式、关联 CSS 中静态引用的
    资源文件；CSS 的资源引用递归扫描并受数量/体积上限约束。
  - Markdown 仅放行其引用的图片等资源；EPUB 解压目录整体放行
    （`registerAll`）。
  - 拒绝 dotfile 路径、目录穿越、指向目录外的符号链接和非普通文件。
  - 资源扩展名白名单排除 `.txt` / `.json` / `.env` 等非 Web 资源类型，
    避免同目录敏感文件被页面读取。
- [x] **页面 sanitizer 白名单化**（`src/sanitize.ts`）
  - 标签白名单：未列出的普通标签展开保留子节点，危险/交互标签移除。
  - 属性过滤：移除 `on*`、`srcdoc`、`action`、`formaction`、`ping` 等，
    校验 URL 协议，图片/媒体仅允许 `data:image|video|audio`。
  - 保留静态复选框（Markdown 任务列表）与 SVG/MathML 内容。
  - 移除不安全 CSS（`javascript:`、`expression(`、`-moz-binding` 等）。
- [x] **注入 CSP**（`src/sanitize.ts`）
  - 每次渲染生成随机 nonce，仅允许注入的 relay 脚本执行。
  - 禁止页面发起 `connect-src`、`form-action`、`frame-src`、`object-src`。
  - 限制样式/图片/媒体/字体来源为 http(s)/data（以及图片的 blob）。
- [x] **移除无 sandbox 回退**（`src/html-view.tsx`）
  - 始终使用 `sandbox="allow-scripts allow-same-origin"`；旧 WebKit 无法
    访问 srcdoc 文档时明确报错，不再退回无隔离模式。
- [x] **回归测试**（`internal/app/local_test.go`）
  - 未引用文件、`.env`、符号链接逃逸返回 404。
  - CSS 引用的字体/背景图可正常加载。
  - Markdown 引用图片可加载，未引用文件被拒绝。

**已知取舍**：本地 HTML 通过 JS 动态请求、但未在静态 HTML/CSS 中出现的资源
现在会被拦截；这是安全优先的取舍，后续如需支持可在明确授权后放开。

---

## 二、未完成项

### P1-1 安全与隐私（剩余部分）

- [ ] **密钥存储**：provider token、代理账号密码仍明文保存在
  `settings.json`（0600，`internal/app/settings.go`）。建议 macOS 使用
  Keychain，其余平台单独加密存储。
- [ ] **远程资源隐私**：sanitizer 当前仍允许远程图片、样式表和字体加载，
  会暴露 IP 与访问痕迹；页面自带 CSS 也可覆盖/隐藏 `mark.lp-mark`。
  建议评估远程资源代理或可选拦截开关，并为阅读器标记样式加隔离优先级。
- [ ] **本地资源服务 CORS**：目录资源与单文件仍返回
  `Access-Control-Allow-Origin: *`。虽然依赖不可猜前缀，但可进一步按请求
  类型或会话 token 收敛。
- [ ] **本地 HTML 隐藏渲染**：JS 渲染本地页面仍会执行页面脚本；白名单已
  阻止读取非静态引用文件，但如需更强隔离，应改为独立沙箱/确认模式。

### P1-2 数据与持久化

- [ ] **结果存储拆分/增量更新**：`docs.results` 仍是整块 JSON，含全文
  sourceText、content 和 SVG 快照（`internal/app/session.go`），文档或结果
  变大后写入放大明显。建议结果独立表或增量存储。
- [ ] **历史与结果保留策略**：`docs` 表无上限增长；建议非收藏历史 LRU
  清理、单条结果尺寸上限、必要时 VACUUM。
- [ ] **Schema 版本迁移**：当前只有 `CREATE TABLE IF NOT EXISTS`
  （`internal/app/session.go`）；后续变更前应引入 `PRAGMA user_version`
  和迁移步骤。
- [ ] **前端保存全量序列化**：`persistOpenTabs` 仍对所有 tab 做完整
  `JSON.stringify` 比对（`src/app.tsx`）；配合增量存储改为只提交变更项。

### P1-3 网页抓取与渲染可靠性

- [x] **JS 页面判定改进**（`internal/app/render.go`）
  - 在可见文本阈值之外，识别常见 SPA 挂载点与框架标记：`#root` / `#app` /
    `#__next` / `#__nuxt` / `app-root`、`ng-version`、`data-reactroot`、
    `data-v-app`，以及脚本中的 `__NEXT_DATA__`、`__NUXT__`、
    `hydrateRoot`、`ReactDOM.createRoot` 等。
  - 当页面带脚本、可见文本低于 shell 上限（800 字符）且命中上述标记时
    触发隐藏窗口渲染；长文档内嵌 root 容器不会被误判。
- [x] **渲染失败显式反馈**（`internal/app/docs.go`、`internal/app/local.go`、
  `src/html-view.tsx`）
  - `FetchedDoc` 新增 `renderError`：渲染超时、无可见正文或其他失败回退到
    原始 shell 时带回可读说明。
  - 页面顶部显示提示条，并提供“重新渲染”和“在浏览器中打开”操作；
    本地文件通过 `Shell.OpenDocument` 打开，网页通过浏览器打开。
  - `needsRender` 判定、渲染失败提示及本地 HTML 路径均有 Go 回归测试。
- [ ] **动态交互页面的能力说明**：当前页面 JS 交互被移除；后续若支持
  直接加载原页面，需要页面内代理脚本 + 消息协议 + 强隔离，并在 UI 上提供
  打开方式选择。

### P1-4 LLM 请求生命周期与上下文

- [x] **取消/停止与重试**：（`src/llm-client.ts`、`src/app.tsx`、
  `src/results-panel.tsx`）
  - 前端每次模型调用都通过 `LlmStream` 持有 `cancel()`；Go 端
    `Channel.close()` 使 `Send` 失败并取消方法 `context`，无需改 Go 签名。
  - 活动请求按 tab/result/turn 跟踪：停止按钮、重试卡片/追问轮、
    删除结果、清空结果、关闭标签页和应用卸载都会取消对应请求。
  - 新增 `stopped` 状态，停止后保留已生成内容并提供重试；失败/停止的
    卡片与追问轮都有重试入口，浏览器 mock 也支持中止。
- [x] **上下文预算**：（`src/llm-context.ts`、`src/llm-client.ts`）
  - 新增 token 估算与默认 32000 预算：翻译/单轮提问保留首尾并截断；
    多轮对话保留初始原文、主回答与最近若干轮，必要时按整轮丢弃旧历史。
  - 卡片与追问轮新增 `contextNote` 并在 UI 中提示输入已被截断；
    该字段随结果持久化。

### P1-5 前端架构与性能

- [x] **拆分 `app.tsx`**：
  - 抽出 `doc-utils.ts`、`external.ts`、`side-tab-item.tsx`、
    `doc-controls.tsx`、`start-view.tsx`、`history-panel.tsx`、
    `anthology-page.tsx`、`tab-content.tsx`。
  - 流式更新隔离：`HtmlView`/`PdfView` 改为 `memo`，`TabContent` 对文档视图
    传入稳定 `docTab`/`pdfTab` 与稳定回调，`ResultsPanel` 的卡片回调保持
    引用稳定，流式 delta 不再重渲染 iframe 包装和未变化的兄弟卡片。
- [x] **统一 sanitizer 策略**：抽出 `src/sanitize-rules.ts`，集中 URL 校正、
  协议校验、事件属性/危险属性、CSS 与 srcset 规则；`sanitize.ts` 与
  `rich-text.ts` 共享这些规则，仅保留各自标签白名单与媒体差异。
- [x] **非活动标签页内存回收**：后台文档标签 60 秒后释放 sanitized HTML /
  PDF 对象并卸载其视图 DOM（`Tab.dormant`，不持久化）；切回时按原地址
  重新加载（网页走 Go 缓存、本地文件重读），标记由结果重建。
- [x] **Markdown 缓存版本自动化**：`scripts/render-version.mjs` 计算渲染
  管线源码哈希并与 `scripts/render-version.json` 记录的版本/哈希比对，
  `typecheck` 与 `build:web` 自动执行检查；管线变化未 bump
  `RENDER_VERSION`（已 bump 至 15）时 `--write` 也会拒绝并提示。

### P2-1 UI、可访问性与双端工具栏

- [x] **共享命令层**：
  - 根目录 `commands.json` 统一声明命令 id、中文文案与快捷键；Go 侧
    `commands.go` 用 `go:embed` 读取，前端 `src/commands.ts` 直接导入，
    原生标题栏、网页 header、macOS「文件 / 显示」菜单和快捷键共享同一份定义。
  - 原 `shell:anthology / history / settings / reader / reload` 分散事件合并为
    `ShellCommand`（`shell:command`）与前端 `runCommand` 单处分发；工具栏按钮
    不再各自维护 toggle 逻辑。
  - 新增命令与快捷键：新建/关闭标签页、打开文件、重新加载、阅读模式、
    放大/缩小/重置缩放、聚焦地址栏。macOS 由应用菜单 accelerator 触发，
    Linux/Windows 由原生窗口快捷键兜底，浏览器模式由页面 keydown 处理；
    地址栏文档打开后的原生/网页行为保持一致。
- [x] **可访问性审计**：
  - 图标按钮补齐 `aria-label`：设置、标签关闭、结果删除、对话框关闭等；
    工具按钮通过 `title` 附带平台化快捷键提示，并设置 `aria-keyshortcuts`。
  - 表单与状态语义补齐：开关 `aria-label`、步进器输入与加减按钮标签、
    颜色色板标签、正文宽度滑块 `aria-label` / `aria-valuetext`；阅读历史
    「已打开」圆点提供可访问名称。
  - 侧栏标签使用 `aria-current` 标记当前页，右键菜单打开自动聚焦第一项并支持
    ↑/↓/Home/End/Esc 与焦点归还；分隔条可聚焦并支持方向键调整结果栏宽度；
    结果来源文本支持 Enter/Space 定位原文；划选工具条与结果面板补齐
    toolbar/dialog 语义。
  - 快捷键与双端工具栏说明已写入 `USAGE.md`。

### P2-2 测试与发布

- [ ] **前端单元测试**：目前只有 `tsc --noEmit`。建议引入 vitest，覆盖
  `sanitize.ts`（XSS/CSP 输入）、`reader-mode.ts`、`selection.ts`、
  `doc-markup.ts`、`session.ts` 等纯逻辑模块。
- [ ] **发布签名与公证**：当前为 ad-hoc 签名、未 notarization；正式分发前
  需配置 Developer ID 签名与公证流程。

---

## 三、已完成项验收记录

- `GOCACHE=/tmp/lamplight-gocache go test ./... -count=1` 通过（含共享命令
  定义与快捷键显示测试、本地资源白名单、渲染失败回退与 JS 页面判定回归测试）。
- `go vet ./...` 通过。
- `bun run typecheck` 通过（含 `scripts/render-version.mjs --check`）。
- `bun run build:web` 通过。

> 注：本机 Go 默认构建缓存目录可能受沙箱限制，必要时显式设置 `GOCACHE`。
