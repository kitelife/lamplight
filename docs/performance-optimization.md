# 青灯伴读：性能 / 体验 / 资源占用 评估与优化计划

> 本文档记录一次面向实现细节的重新评估，以及按优先级落地的改进清单。
> 每条建议都标注了证据位置，便于回溯与验收。

## 摘要

整体架构（Go 服务 + mygo 单 WebView + React）分层清晰，且已做了正确的取舍：
Markdown/EPUB 渲染落盘缓存、pdf.js 懒加载、Graphviz/Mermaid/Prism 动态导入、
会话防抖保存、崩溃恢复。

当前性能与资源问题集中在 4 条热点路径：

1. 流式输出以 token 为粒度驱动整棵 React 树更新，并对增长中的文本反复做
   Markdown + Sanitize，复杂度约 $O(n^2)$。
2. 所有标签页常驻挂载，隐藏页仍持有完整 iframe DOM / PDF canvas；
   全局 hover/focus 状态会波及所有文档。
3. PDF 走 base64 跨 JS bridge 全量传输，canvas 不回收，缩放整页重建。
4. 会话/历史无上限增长并同步序列化；HTML 抓取与隐藏窗口渲染没有缓存。

---

## 一、性能问题（按收益排序）

### P0-1 流式渲染粒度过粗

**证据**

- 每个 delta 都 `setTabs` 复制 tabs 数组、tab、results 数组：
  `src/app.tsx:943`、`src/app.tsx:954`
- 流式卡片每次 delta 重跑 `marked + DOMParser + sanitize`：
  `src/results-panel.tsx:422` → `src/rich-text.ts` 的 `renderRich`
- 每次 results 变化强制 `scrollTop = scrollHeight`：
  `src/results-panel.tsx:76-80`

**影响**

- 单次回答的渲染成本按文本长度累加，约 $O(n^2)$；长回答越到后面越卡。
- 每个 delta 触发 App 全量重渲染，所有 `TabContent`/`ResultCard` 参与
  reconcile；隐藏标签页也被牵连。
- Go 侧每个 delta 一次 `Channel.Send`（`internal/app/llm.go:488` 扫描循环），
  IPC 频率等于 token 频率。

**改进**

1. Go 端合批：在 `anthropicCompleteMessages` / `scanLogoscode` 的 `send` 外包一层
   40–60ms 或 1–2KB 的 coalescing buffer，再发 bridge。
2. 前端 rAF 节流：`streamResult` 用 ref 累积待追加文本，`requestAnimationFrame`
   每帧最多 flush 一次（约 30fps），而不是逐 delta `setState`。
3. 流式期间降级渲染：`status === "streaming"` 时用纯文本/轻量 Markdown
   （或低频 `renderRich`），`done` 后再做一次完整富文本渲染。
4. `ResultCard`、`TabContent`、`ResultsPanel` 加 `React.memo`；
   把 `src/app.tsx:1368` 的内联 `onActivateResult` 改成稳定 `useCallback`。
5. 滚动跟随改为 rAF 合并，避免每 delta 一次强制布局。

**预期**：流式期间主线程占用与掉帧显著下降，长回答从“越写越卡”变为平滑。

---

### P0-2 所有标签页常驻挂载，跨文档状态扩散

**证据**

- 所有 tab 一次性渲染，仅靠 CSS 隐藏：
  `src/app.tsx:1332`、`src/app.tsx:1748`、`src/app.module.css:304`
- 每个 HTML tab 持有一个完整 `srcdoc` iframe：`src/html-view.tsx:769-776`
- `activeResult`（hover）是全局状态，传入所有 tab：`src/app.tsx:1367`，
  并在所有 `HtmlView`/`PdfView` 生效：`src/html-view.tsx:575`、`src/pdf-view.tsx:384`

**影响**

- 内存随“打开过的标签页数”线性增长；大文档/大 PDF 多开时是主要内存来源。
- 鼠标在多张卡片间移动会触发 App 重渲染，并对**每个** iframe 执行
  `setActiveMark`，隐藏页也做 DOM 操作。
- 单 WebView 意味着所有 iframe 共享一个渲染进程，任一重页都可能把整个 UI
  拖垮（现有 crash-recovery 是兜底，不是隔离）。

**改进**

1. 低风险版：`React.memo(TabContent)`；只把 `activeResult`/`scrollTo`/
   `focusedResult` 等信号传给 `visible` 的 tab（非活动 tab 传 `null`），
   并在 `HtmlView`/`PdfView` 的副作用里加 `visible` 守卫。
2. LRU 挂载：保留“当前 + 最近 k 个”文档挂载，其余卸载为占位；卸载前把
   scroll/zoom 存回 tab，激活时用已缓存的 `tab.html` 重建 iframe。k 可配置。
3. PDF 隐藏时释放 canvas（见 P0-3）。
4. 长期：把文档渲染域与 UI 域拆到不同 WebView（进程隔离），或统一走
   offscreen Renderer。

**取舍**：常驻挂载换来“切页瞬时、状态不丢”，但代价是内存与全局状态扩散。
用 LRU 折中，而不是二选一。

---

### P0-3 PDF：base64 跨桥、全页占位、canvas 不回收、缩放重建

**证据**

- `ReadPDF` 返回最大 256MB 字节：`internal/app/docs.go:316-327`
- 前端存 base64 并 base64 解码：`src/types.ts:45`、`src/pdf-view.tsx:57`、
  `src/pdf-view.tsx:211`
- 打开时对**每一页** `getPage` 建占位：`src/pdf-view.tsx:304-318`
- canvas 只在 `pdf/paneWidth/zoom` 变化时 `replaceChildren()`：
  `src/pdf-view.tsx:324-329`
- zoom 在依赖里，缩放会清空并重建所有页：`src/pdf-view.tsx:330`

**影响**

- 峰值内存约为文件大小的 3–4 倍（Go `[]byte` + bridge 字符串 + `atob` 字符串
  + `Uint8Array`）；100MB PDF 可到数百 MB。
- 滚过的页面 canvas 永久保留，内存随阅读进度单调增长。
- 每次缩放整页重建，滚动位置与视觉连续性都会跳。

**改进（收益最大的一项）**

1. PDF 不再跨桥传字节：复用现有 loopback `localAssets`
   （`internal/app/local.go`）新增“单文件”注册并返回 URL；前端改
   `pdfjs.getDocument({ url, cMapUrl, standardFontDataUrl, rangeChunkSize })`。
   Go 的 `http.FileServer` 原生支持 Range，pdf.js 可按需拉取。
2. canvas 虚拟化：只保留视口附近（如 rootMargin 1–2 屏）已渲染页，滚出后释放
   canvas/text layer，回来再渲染；用 Map 记录已渲染页。
3. 缩放去抖 150–200ms，只重渲染可见页，不整体 `replaceChildren`。
4. 占位尺寸用代表性页（首页或首 3 页）推算，避免对每页 `getPage`。
5. `pdfText`（`src/pdf-view.tsx:633`）改为并发 4 页、达到上限即停。

---

### P1-1 网页抓取/渲染无缓存；`htmlTitle` 低效

**证据**

- `Fetch` 每次重新网络请求：`internal/app/docs.go:112-208`
- 动态页每次新建隐藏窗口渲染，settle 1.2s、最长 6s、总超时 20s：
  `internal/app/render.go:42-59`
- `indexOfFold` 对整段 body 做两次 `strings.ToLower(string(b))`：
  `internal/app/docs.go:289-291`

**改进**

- 增加页面缓存（与 Markdown 缓存同思路）：磁盘/内存 LRU，按 URL 存
  `raw HTML + final URL + title + ETag/Last-Modified + 时间戳`；支持 TTL
  与手动刷新；Renderer 的渲染结果也按 URL 缓存。
- `htmlTitle` 改用 `html.Tokenizer` 只读到 `</head>`，或 `bytes.Index`，
  避免全量小写复制。
- 动态页渲染阶段给出明确状态（“已连接 / 浏览器渲染中”），并允许取消。

---

### P1-2 启动恢复并发加载全部标签页

**证据**：`src/app.tsx:714-719` 对每个 restored tab 立即
`loadPdf/loadLocalPath/loadUrl`。

**影响**：多标签恢复时同时发 N 个 fetch、N 个 offscreen render
（Renderer 还有全局互斥串行）、N 个 PDF 解码，启动 CPU/内存尖峰，首屏被拖慢。

**改进**：先恢复活动 tab 并返回首屏；其余按并发 2、在首帧后或
`requestIdleCallback` 中排队；PDF 只在首次真正激活时读取。

---

### P1-4 标记重建为 $O(N \times M)$（会话体积见「三、资源占用」）

**证据**

- 每个 result 调 `markTextInDoc` 全文档扫描：`src/selection.ts:70+`
- HTML 在 `docReady/readerMode/frameLoaded` 变化时先 `unwrapAllMarks` 再逐条重建：
  `src/html-view.tsx:467-471`
- PDF 每渲染一页就对所有 result 重试 `markRestored`：`src/pdf-view.tsx:297`

**改进**：对文档文本建一次索引（节点/偏移 → 文本），批量匹配所有结果；
PDF 按页增量建立 mark，避免每页遍历全部结果。

---

## 二、体验问题

- **流式抖动/闪烁**：整块 `innerHTML` 每 delta 替换 + 强制滚动到底。
  配合 P0-1 的节流与“流式纯文本、结束再富文本”能显著改善。
  → 已修（P0-1）。
- **首屏体积（改前）**：首屏 `index` JS 938KB、CSS 121KB；KaTeX 已静态进入主包
  （`src/rich-text.ts`、`src/math-render.ts` 顶层 import，dist 中 katex 标识
  600+ 次）。`viz` 1.36MB、`pdf.worker` 1.27MB、`pele` 705KB 已是懒加载。
  → 已修（P2-1）：改后 index 629KB / CSS 90KB，KaTeX 259KB + 样式 30KB
  独立按需加载；`viz`/`pdf.worker`/`pele` 仍为懒加载。
- **动态页等待无反馈**：最长 20s 的隐藏窗口渲染只有骨架屏。建议展示阶段与
  耗时，提供取消。→ 未做。
- **恢复体验**：目前所有标签同时转圈；改为活动 tab 优先。→ 已修（P1-2）。
- **PDF 缩放跳变**：整页重建导致位置漂移；配合 P0-3 去抖与局部重渲染。
  → 已修（P0-3）。
- **hover 跨文档 DOM 开销**：见 P0-2，鼠标移动会触发隐藏 iframe 的 mark 更新。
  → 已修（P0-2，信号只下发给活动 tab）。

---

## 三、资源占用

- **内存**：常驻标签页的 iframe DOM、PDF canvas、bridge 上的 HTML/PDF 大对象
  是三大来源。建议给 bridge 单次载荷设上限并对超限文档走 loopback URL。
  → PDF 已改 loopback + canvas 虚拟化（P0-3）；HTML 仍走 `srcdoc`，
  标签页仍常驻挂载（未做 LRU）。
- **CPU**：`sanitizeHtml`（`src/sanitize.ts:139`）在打开文档时同步跑在主线程，
  大页面会直接卡 UI；Markdown/KaTeX 同理。中期建议把解析/渲染移到 Worker，
  或 Go 侧用 `golang.org/x/net/html` 做白名单净化后由 loopback + CSP 加载，
  避免 `srcdoc` 大字符串。→ 未做（P2-3）。
- **磁盘（改前）**：Markdown 缓存 16 × 8MB ≈ 128MB 尚可；EPUB 缓存是 8 个目录 ×
  单本解压上限 1GB，最坏可达 8GB。
  → 已修（P2-2）：EPUB 改为目录数 + 总字节双重预算（8 本 / 2GB），
  解压改为流式，超限明确报错。
- **会话文件（改前）**：`recent` 没有上限，且每条都保存全部 results
  （`src/session.ts:191`）；同一文档可能同时存在于 `tabs`、`recent`、
  `favorites` 三份。`Session.Save` 在 Go 侧还会 `json.Valid` 全量解析一次
  （`internal/app/session.go:53`），与前端 `JSON.stringify` 叠加。超过 16MB
  后保存失败只打 console（`saveSession` 静默），用户会丢会话。
  → 已修（P1-3）：会话改为 SQLite（`history.db`，文档存储见
  `internal/app/session.go`），每个文档一行，`results` 只在该行的 JSON 列里
  保存一份，不再有 `tabs`/`recent`/`favorites` 三份副本。启动时只读取标签页
  结果、最近 200 条历史元数据和收藏元数据；打开文档时才从对应行取 results。
  写入按文档增量进行，布局/流式更新只改变化的行，`updated_at` 只在真正阅读
  时前移，不会打乱历史顺序。旧 `session.json` 首次启动时自动迁移并改名为
  `.migrated`；16MB 上限只用于这条一次性导入路径。前端 dev 模式用
  localStorage 实现同一 API。
- **历史顺序**：同一毫秒内的两次写入曾让 `updated_at` 相同，历史顺序取决于
  插入顺序。→ 已修：阅读时间戳严格递增，查询再以 `id` 兜底。
- **渲染进程**：每次动态页渲染新建并销毁一个隐藏窗口；可考虑复用渲染窗口池。

---

## 四、实施路线

| 优先级 | 改动 | 主要文件 | 收益 | 工作量 |
|---|---|---|---|---|
| P0-1 | 流式合批 + rAF 节流 + memo + 流式降级渲染 | `internal/app/llm.go`、`src/app.tsx`、`src/results-panel.tsx`、`src/rich-text.ts` | 流式 CPU/掉帧大幅下降 | 中 |
| P0-2 | 隐藏 tab 降载 + 状态按 tab 隔离 + memo | `src/app.tsx`、`src/html-view.tsx`、`src/pdf-view.tsx` | 多开内存与 hover 开销下降 | 中 |
| P0-3 | PDF 改 loopback URL + canvas 虚拟化 + zoom 去抖 | `internal/app/local.go`、`internal/app/docs.go`、`src/pdf-view.tsx` | 峰值内存降一个量级，缩放顺滑 | 中 |
| P1-1 | 页面抓取/渲染缓存 + `htmlTitle` 优化 | `internal/app/docs.go`、`internal/app/render.go` | 重复打开接近瞬时 | 中 |
| P1-2 | 启动恢复串行化/活动优先 | `src/app.tsx` | 首屏更快 | 低 |
| P1-3 | 会话改 SQLite：按文档存一行、启动只取元数据、写入增量 | `src/session.ts`、`src/history.ts`、`src/app.tsx`、`internal/app/session.go` | 修正确性隐患 + 降低内存与写盘开销 | 中 |
| P1-4 | 标记批量重建 | `src/selection.ts`、`src/html-view.tsx`、`src/pdf-view.tsx` | 长文档恢复/切换更顺 | 中 |
| P2-1 | KaTeX/设置面板按需加载、manualChunks | `vite.config.ts`、`src/rich-text.ts`、`src/app.tsx` | 首屏体积下降 | 低 |
| P2-2 | EPUB 流式读取、缓存字节预算 | `internal/app/epub.go` | 大书峰值内存与磁盘可控 | 中 |
| P2-3 | 渲染/净化移出主线程（Worker 或 Go 侧净化 + loopback iframe） | 多处 | 大文档打开不再卡 UI | 高 |

### 验证方式

- 流式：记录首字延迟、回答期间平均帧间隔、长回答（8k token）总卡顿时长；
  对比改前/改后。
- PDF：同一 100MB 文件打开后的进程 RSS、滚动 100 页后的 canvas 数量与 RSS、
  缩放时掉帧。
- 会话：构造 500 条 recent + 多结果，测量 `history.db` 大小、启动载荷大小与
  单次按文档保存耗时，确认启动内存不随历史总量增长。
- 迁移：用旧 `session.json` 启动一次，确认文档、结果、收藏标签齐全，
  原文件改名为 `.migrated`。
- 启动：10 个标签恢复的首屏时间与峰值内存。

---

## 五、落地状态

- [x] 文档归档
- [x] P0-1 流式渲染
- [x] P0-2 标签页降载（后台标签保持挂载；未做 LRU 卸载）
- [x] P0-3 PDF 加载与渲染（loopback URL + 画布虚拟化 + 缩放去抖）。
  实测 `http.ServeFile` 在该环境会因 sendfile 受限而截断响应（`Content-Length`
  正常但 512 字节即 `unexpected EOF`），故改用 `http.ServeContent` 并对
  `bufferedFile` 隐藏 `*os.File` 具体类型以强制走普通 copy 路径
- [x] P1-1 页面缓存（内存 LRU + 10 分钟 TTL，按 URL 命中；未做手动刷新）+ `htmlTitle` 原地扫描
- [x] P1-2 恢复顺序（活动标签优先，其余空闲后串行加载）
- [x] P1-3 会话改为 SQLite（每文档一行，results 随行保存；启动只加载标签页
  结果、最近 200 条历史与收藏元数据，打开文档时再取结果；旧 `session.json`
  一次性迁移；前端写入串行、按文档增量保存）
- [x] P1-4 标记批量重建（单次建文本索引，批量匹配后逆序写入）
- [x] P2-1 设置/收藏标签对话框按需加载；KaTeX 改为首次使用时动态加载
  （`src/katex-runtime.ts`，含样式注入），Mermaid 的 KaTeX 解析器拆到
  `mermaid-math-katex.ts` 随 Pele 懒加载，`renderRich`/`sanitizeHtml`
  改为异步等待数学运行时。首屏 index 939KB → 629KB，CSS 120KB → 90KB；
  katex 259KB 与样式 30KB 独立按需加载
- [x] P2-2 EPUB 缓存改为目录数 + 总字节双重预算（8 本 / 2GB）；
  归档改为基于 `*os.File` 的流式解压，不再整本读入内存
  （哈希仍会完整读一遍文件，属 I/O 而非内存占用）；
  `epubLimit` 超限时明确报错“文件过大”
- [ ] P2-3 本次不实施（收尾）：render/sanitize 仍在主线程（Worker 无可靠
  DOMParser，Go 侧净化会复制白名单并改变安全模型），留作后续独立 spike

---

## 六、验收记录

- 自动化：`bun run typecheck`、`GOCACHE=/tmp/lp-gocache go test ./...`、
  `bun run build:web` 均通过（2026-12-04）。
  > 注：本机 Go 默认缓存目录不可写，测试需显式 `GOCACHE`；
  > `mygo` 相关命令同样需要（`bunx mygo generate` 已重新生成 `src/mygo.ts`）。
- 新增回归测试：`TestFetchCachesPages`、`TestHtmlTitle`、
  `TestLocalAssetsServesRegisteredFile`、`TestReadEPUBRejectsOversizedFile`，
  并扩展 `TestUnpackEPUBSkipsUnsafeEntries` 覆盖流式解压入口。
- 构建产物：`index` 629KB (gzip 205KB)、CSS 90KB；`katex` 259KB、
  `katex-css` 30KB、`mermaid-math-katex` 0.79KB 为按需 chunk；
  主包中 `KaTeX_Main` 出现次数为 0。
- 人工验收（已通过）：浏览器预览 `bun run dev:web`（127.0.0.1:5173）。
  为此在 `src/dev-mock.ts` 补了四条数学路径的夹具：
  示例文章行内/独立公式（sanitize 路径）、`sample.md` 公式 + 带 `$…$`
  标签的 Mermaid（文档渲染路径）、Ask mock 回答结尾公式（结果卡片路径）。
  结果符合预期：无原始 LaTeX 闪现，公式与 Mermaid 标签数学均正常渲染。
