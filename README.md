<div align="center">
  <img src="resources/icon.png" width="120" alt="青灯伴读" />

  <h1>青灯伴读 · Lamplight</h1>

  <p><strong>一盏灯，一本书，一位随叫随到的 AI 读者。</strong></p>

  <p>为深度阅读而生的 macOS 阅读器：网页、Markdown、EPUB、PDF 都能读，<br>
  划选即可翻译、提问、写批注，原文与回答始终并排。</p>

  <p>
    <img src="https://img.shields.io/badge/macOS-12%2B-000000?logo=apple&logoColor=white" alt="macOS 12+">
    <img src="https://img.shields.io/badge/Apple%20Silicon%20%7C%20Intel-DMG-2F6F73" alt="Apple Silicon and Intel">
    <img src="https://img.shields.io/badge/Go-1.27-00ADD8?logo=go&logoColor=white" alt="Go 1.27">
    <img src="https://img.shields.io/badge/mygo-0.8-6E8B9A" alt="mygo 0.8">
    <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white" alt="React 19">
  </p>

  <p>
    <a href="https://github.com/kitelife/lamplight/releases/latest"><strong>下载安装</strong></a>
    ·
    <a href="USAGE.md">使用指南</a>
    ·
    <a href="#本地开发">本地开发</a>
  </p>

  <img src="docs/images/screenshot.png" width="900" alt="青灯伴读：左侧原文高亮，右侧并排显示译文">
</div>

---

## 为什么是青灯伴读

大多数翻译工具把阅读变成「逐句替换」：读完一篇长文，收获的是一堆碎片，而不是理解。

青灯伴读不接管你的阅读。它把原文留在左边，把 AI 的回答放在右边；高亮、对照、追问，像一位坐在你旁边、读过同一篇文章的读者。你停下来时它才开口，你追问时它才继续。

> 名字取自「青灯黄卷」——一盏青灯，一卷书。

## ✨ 核心特性

### 划选，然后发问

| 操作 | 你会得到 |
| --- | --- |
| **翻译** | 英译中，流式输出，边生成边阅读 |
| **Ask…** | 对选中内容输入任意问题：解释、改写、追问作者的意图 |
| **标记** | 给选中文字写下自己的批注，随时可以修改 |

- 翻译和提问会自动带上选中内容所在**整段的上下文**，代词、术语不再断章取义
- 结果卡片与原文划线**双向关联**：点原文划线定位卡片，点卡片回到原文
- 每张卡片都能继续追问，多轮对话留在同一张卡片里；卡片中的链接交给系统默认应用打开，不在应用内跳转
- 结果自动滚动到位，可以折叠、删除或整体清空

### 不只一段，而是整篇

在文档任意位置右键，选择 **正文翻译** 或 **正文问答…**：应用先提取正文主内容，再把整篇交给模型。适合刚打开一篇文章时先问一句「这篇文章的核心结论是什么？」

### 四种文档，一种阅读体验

- **网页** — 输入 URL 直接读。正文由 JavaScript 生成的页面会在后台窗口渲染后再读取；遇到 Cloudflare 人机验证时也会尝试完成挑战、取回正文
- **阅读模式** — 普通 HTML 网页可一键提取正文，过滤导航、广告、评论与侧栏，用应用主题和文档排版设置重新排版；再点一次回到原页面
- **Markdown / HTML** — 本地文件或路径，Markdown 会渲染成适合长文阅读的版式；标题自动生成目录，点击即可跳到对应章节
- **EPUB** — 解包缓存、按书脊顺序合并，保留原书的样式、图片、字体与目录，章节间链接可在文内跳转
- **PDF** — pdf.js 按页懒加载，可划选；保留文档自带的目录，点击目录项可直接跳到对应章节；正文目录页里的章节链接也能点击跳转；扫描件会明确提示没有文本层

打开文档后，顶部地址栏显示当前路径并变为只读；框内右侧可以切换阅读模式（仅普通 HTML 网页），或用系统默认应用打开当前文档。要打开另一篇文档，新建标签页即可。

另外：拖拽文件到窗口即可打开；支持多标签、最近阅读、可搜索的阅读历史和「文选」收藏。收藏时可以给文档加标签，文选页可按标签筛选、按标题搜索。收藏时会连同阅读助手的结果一起保存，下次打开自动恢复。

### 为中文读者打磨的排版

- 6 种「Inkstone」主题：玄墨、玄墨 · 柔光、宣纸、宣纸 · 柔光、沧海、青瓷，也可跟随系统外观
- Markdown 支持 KaTeX 公式、Graphviz 图、Obsidian Callout 和多种代码高亮主题，渲染结果带缓存
- 正文字体与回退字体可以分开设置：英文用衬线、中文用宋体也没问题；字号与正文宽度均可调
- 划选原文的标记可用颜色块或下划线，颜色跟随主题或自行指定
- 阅读助手的字体、字号独立于文档，不互相将就

### 模型自由，数据留在本地

- 支持任意 **Anthropic Messages API** 兼容服务，以及 **Grok**（xAI Responses API）：接口格式、Base URL、Token、Model 自己填
- 可以配置多个 Provider 一键切换，也可以改用本机的 **Agent CLI**（如 claude、codex、gemini）作为引擎
- 网络代理支持系统 / HTTP / HTTPS / SOCKS5 与绕过列表，可保存多套代理配置随时切换启用；模型请求默认走启用的代理，可关闭改为直连
- 没有账号体系，没有遥测。设置、会话、渲染缓存都保存在本机；只有在你触发翻译或提问时，选中的文字才会发送给你自己配置的模型服务

### 桌面应用该有的样子

- 关闭窗口时隐藏到后台（托盘 / Dock），标签页与结果原地保留；点击托盘或 Dock 图标恢复，托盘右键菜单可以退出
- 原生标题栏，全屏时自动隐藏，`Cmd+L` 可重新呼出
- 会话自动保存，重新打开时回到上次的位置。标签页、阅读助手结果与收藏按文档存在本地 SQLite（`history.db`），旧版本的 `session.json` 首次启动时自动迁移

## 下载安装

需要 **macOS 12 或更高版本**，支持 Apple Silicon 与 Intel。

1. 前往 [Releases](https://github.com/kitelife/lamplight/releases/latest) 下载对应架构的安装包：
   - Apple Silicon：`lamplight-<version>-arm64.dmg`
   - Intel：`lamplight-<version>-amd64.dmg`
2. 打开 DMG，把「青灯伴读」拖进「应用程序」。
3. 首次启动如果提示「无法验证开发者」，在 Finder 中右键应用选择「打开」，或到 **系统设置 → 隐私与安全性** 中允许打开。

> 当前构建使用 ad-hoc 签名，尚未做 Apple 公证。正式分发需要配置 Developer ID 与 notarization，详见[打包与发布](#打包与发布)。

## 快速上手

1. **打开一篇文档**：在新标签页的地址栏输入 URL、点击「打开文件」，或直接把文件拖进窗口。
2. **划选一段英文**，在浮出的工具条上选择「翻译」「Ask…」或「标记」。
3. **继续追问**：在右侧卡片的追问框里输入问题，`Enter` 发送，`Shift+Enter` 换行。
4. **处理整篇正文**：在正文任意位置右键，选择「正文翻译」或「正文问答…」。
5. **收藏好文章**：右击文档标签 →「收藏」，可顺手加上标签；之后可以在「文选」里按标签筛选或按标题搜索，继续阅读。

第一次使用前，请在设置里配置模型 Provider 或 Agent CLI。完整说明见 [USAGE.md](USAGE.md)，应用内「帮助 → 使用指南」打开的也是同一份文档。

## 配置大模型

| 模式 | 适合谁 | 需要填写 |
| --- | --- | --- |
| **Provider**（默认） | Anthropic 兼容 API 或 Grok（xAI） | 名称、接口格式、Base URL、Token、Model |
| **Agent CLI** | 本机已安装 agent CLI（claude、codex、gemini 等） | 命令路径、模型、命令行参数（支持 `{prompt}` / `{model}` 占位符） |

接口格式选 **Anthropic（Messages API）** 或 **Grok（Responses API）**。Grok 的配置示例：Base URL `https://api.x.ai/v1`、Model `grok-4.7`，Token 在 [console.x.ai](https://console.x.ai) 生成。Base URL 填到域名、`/v1` 或完整路径（`/v1/messages`、`/v1/responses`）都可以，应用会自动补全。配置保存在 `~/Library/Application Support/青灯伴读/settings.json`。

## 本地开发

```bash
bun install
bun run dev        # 启动桌面应用（mygo dev）
bun run dev:web    # 只在浏览器中运行前端，使用 mock 数据，无需模型 Key
bun run typecheck  # tsc --noEmit
bun run build      # 打包应用，产物在 build/
go test ./...      # Go 服务测试
```

- **Go 1.27+**：编译后端
- **Bun**：安装依赖、运行前端构建；`mygo` CLI 随 `mygo-cli` 依赖一起安装
- **macOS**：打包 `.app` / `.dmg` 需要；纯前端开发在 Linux 上也能跑

需要完整走一遍真实应用流程时：

```bash
LAMPLIGHT_E2E=1 go test -run TestE2E -v .
```

## 项目结构

```text
main.go                # 原生窗口、标题栏、菜单与托盘
internal/app/          # Go 服务：文档抓取与解析、LLM 流式调用、设置、会话、字体、代理
src/                   # React 阅读器
  app.tsx              # 标签页、阅读区与阅读助手面板
  markdown-*.ts        # Markdown / EPUB 渲染、公式、Callout、缓存
  pdf-view.tsx         # pdf.js 阅读器
  mygo.ts              # mygo generate 生成的前后端类型化绑定
resources/             # 应用与托盘图标
docs/                  # README 使用的截图
.github/workflows/     # macOS 双架构构建与发布
```

## 架构

```text
┌────────────────┐   类型化绑定 / Channel   ┌────────────────────────┐
│ React 前端      │ ◄─────────────────────► │ internal/app (Go)      │
│ src/           │                          │ 文档抓取 · LLM · 设置    │
└───────┬────────┘                          └───────────┬────────────┘
        │                                               │
        └──────────── mygo（WebView + 原生 UI）──────────┘
                              │
                    macOS 窗口 / 菜单 / 托盘
```

- 前端由 `mygo build` 编译并嵌入单个 Go 可执行文件，最终打成 `.app` 与 `.dmg`
- Go 侧不依赖 cgo，因此两个架构都能在任意一台 macOS 机器上编译；签名和 DMG 制作只需要 macOS 工具链
- 桌面框架为 [mygo](https://mygo.egoist.dev/)，UI 层使用 React 19、Vite 8 与 TypeScript 7

## 打包与发布

本地同时构建 Apple Silicon 与 Intel 两个安装包：

```bash
bun run build -- -platform darwin/arm64,darwin/amd64
# build/darwin-arm64/lamplight-<version>-arm64.dmg
# build/darwin-amd64/lamplight-<version>-amd64.dmg
```

CI 由 [`.github/workflows/build-macos.yml`](.github/workflows/build-macos.yml) 负责：

- push 到 `main`：在 `macos-15` 上构建两个架构的 dmg 并上传为 artifact
- push 版本标签（`1.0.0` 或 `v1.0.0`）：构建成功后自动创建对应的 GitHub Release 并附上两个 dmg

正式分发前，需要在 `mygo.config.ts` 中配置 `macos.signingIdentity` 与 `macos.notarize`，并在 workflow 中导入证书与公证凭据。否则用户首次打开时需要手动放行。

## 更多文档

- [USAGE.md](USAGE.md) — 完整使用指南，与「帮助 → 使用指南」内容一致
- [design-note.md](design-note.md) — 最早的设计思路

## 致谢

站在这些项目之上：[mygo](https://github.com/egoist/mygo)、[React](https://react.dev/)、[Vite](https://vite.dev/)、[pdf.js](https://mozilla.github.io/pdf.js/)、[KaTeX](https://katex.org/)、[Prism](https://prismjs.com/)、[viz-js](https://github.com/mdaines/viz-js)、[Radix UI](https://www.radix-ui.com/)、[Motion](https://motion.dev/)。

如果它让你的下一次阅读轻松了一点，欢迎点个 Star ⭐。
