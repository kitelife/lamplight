/**
 * Browser-mode stand-ins for the Go services, active when the page runs in a
 * plain browser or webview (not inside the app), so the reading flow can be
 * exercised without MyGo. They answer only the explicit mock URLs; real URLs
 * are never hijacked.
 */
import type { Config } from "@/mygo";
import { DEFAULT_DOC_WIDTH } from "@/doc-width";
import { DEFAULT_DOC_FONT_SIZE } from "@/doc-font";

export interface FetchedDoc {
  url: string;
  html: string;
  title: string;
  /** "markdown" when html carries unrendered Markdown source, "epub" for
   *  a joined EPUB book. */
  format?: string;
  /** Set when the page is a local file served by the app. */
  localPath?: string;
}

/** The only URL the mock serves, so a browser tab never sees fake content
 *  for a real address. */
export const MOCK_URL = "mock://article";

const sampleArticle = `<!doctype html>
<html>
<head>
<title>The Lamplight Sample Article</title>
<style>
  body { font-family: Georgia, serif; max-width: 720px; margin: 40px auto; padding: 0 24px; color: #1a1a1a; line-height: 1.7; }
  h1 { font-size: 30px; }
  a { color: #3366cc; }
</style>
</head>
<body>
<h1>The Attention Mechanism</h1>
<p>The attention mechanism allows a model to focus on the relevant parts of the input when producing each element of the output. Instead of compressing an entire sequence into a single fixed-size vector, attention computes a weighted sum over all input positions, where the weights are learned from the data.</p>
<p id="target">Self-attention, also known as intra-attention, relates different positions of the same sequence to build a representation of that sequence. It has become the core building block of Transformer architectures, powering large language models.</p>
<p>The scaled dot-product attention is $$\\mathrm{Attention}(Q, K, V) = \\mathrm{softmax}\\!\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right) V$$ and the key width is $d_k = 64$.</p>
<p>For a deeper dive, see the <a href="https://example.com/transformers">original Transformer paper</a> and its many follow-up works.</p>
</body>
</html>`;

export async function mockFetch(url: string): Promise<FetchedDoc> {
  if (url !== MOCK_URL) {
    throw new Error(
      "浏览器预览无法抓取真实网页（需要 Go 服务）。请在 Lamplight 应用中打开此地址；浏览器预览仅支持 mock://article",
    );
  }
  await sleep(300);
  return { url, html: sampleArticle, title: "The Lamplight Sample Article" };
}

/** A minimal one-page PDF with two text lines, for testing the PDF flow. */
function samplePdfBase64(): string {
  const text = [
    "BT /F1 14 Tf 72 700 Td (Self-attention relates different positions) Tj",
    "0 -22 Td (of the same sequence to build a representation.) Tj",
    "0 -22 Td (It powers large language models.) Tj ET",
  ].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return btoa(pdf);
}

export async function mockReadPDF(path: string): Promise<string> {
  await sleep(300);
  if (path !== "/mock/sample.pdf") throw new Error(`mock: no such file: ${path}`);
  // The app serves a PDF by URL; browser mode uses a data URL instead.
  return "data:application/pdf;base64," + samplePdfBase64();
}

export async function mockReadHTML(path: string): Promise<FetchedDoc> {
  await sleep(300);
  if (path !== "/mock/sample.html") throw new Error(`mock: no such file: ${path}`);
  return { url: "mock://local/sample.html", html: sampleArticle, title: "The Lamplight Sample Article" };
}

/** A Markdown document for the browser-mode preview. */
export const sampleMarkdown = `# The Attention Mechanism

Self-attention relates different positions of the same sequence to build a
representation of that sequence. It is the core building block of the
Transformer architecture.

## Why it matters

- It handles **long-range** dependencies.
- Its weights come from the data, not from a fixed window.
- It scales with the sequence, not with the distance.

> Attention is all you need.

### Formula

The scaled dot-product attention is:

$$\\mathrm{Attention}(Q, K, V) = \\mathrm{softmax}\\!\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right) V$$

An inline formula, like $d_k = 64$, renders in the paragraph.

\`\`\`python
def attention(Q, K, V):
    scores = Q @ K.T / math.sqrt(len(K))
    return softmax(scores) @ V
\`\`\`

| Component | Role |
| --- | --- |
| Query | What to look for |
| Key | What is on offer |
| Value | What is passed on |

\`\`\`mermaid
flowchart LR
  Q["Query $Q$"] --> S["Score $\\frac{QK^\\top}{\\sqrt{d_k}}$"]
  K["Key $K$"] --> S
  S --> V["Output $\\alpha V$"]
\`\`\`
`;

export async function mockReadMarkdown(path: string): Promise<FetchedDoc> {
  await sleep(300);
  if (path !== "/mock/sample.md") throw new Error(`mock: no such file: ${path}`);
  return { url: "mock://local/sample.md", html: sampleMarkdown, title: "", format: "markdown" };
}

/** A joined EPUB page for the browser-mode preview. */
export const sampleEPUB = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>The Lamplight Sample Book</title>
<style>
  body { font-family: Georgia, serif; margin: 0; color: #1a1a1a; line-height: 1.75; }
  article { max-width: 720px; margin: 0 auto; padding: 40px 28px 96px; }
  .chapter + .chapter { margin-top: 3em; padding-top: 2em; border-top: 1px solid #ddd; }
  .toc { margin-bottom: 2em; }
</style>
</head>
<body>
<article class="lp-epub">
  <details class="lp-epub-toc"><summary>目录</summary><ol>
    <li><a href="#lp-ch-0">第一章 · 注意力</a></li>
    <li><a href="#lp-ch-1">第二章 · 自注意力</a></li>
  </ol></details>
  <section class="chapter" id="lp-ch-0">
    <h1>第一章 · 注意力</h1>
    <p id="target">The attention mechanism allows a model to focus on the relevant parts of the input when producing each element of the output.</p>
  </section>
  <section class="chapter" id="lp-ch-1">
    <h2>第二章 · 自注意力</h2>
    <p>Self-attention relates different positions of the same sequence to build a representation of that sequence.</p>
  </section>
</article>
</body>
</html>`;

export async function mockReadEPUB(path: string): Promise<FetchedDoc> {
  await sleep(300);
  if (path !== "/mock/sample.epub") throw new Error(`mock: no such file: ${path}`);
  return { url: "mock://local/sample.epub", html: sampleEPUB, title: "The Lamplight Sample Book", format: "epub" };
}

/** The browser preview has no native file dialog, so successive clicks of
 *  "打开文件" cycle through one sample of each readable format. */
const MOCK_OPEN_PATHS = ["/mock/sample.html", "/mock/sample.md", "/mock/sample.epub", "/mock/sample.pdf"];
let mockOpenIndex = 0;

export async function mockOpenDocument(): Promise<string> {
  await sleep(200);
  const picked = MOCK_OPEN_PATHS[mockOpenIndex % MOCK_OPEN_PATHS.length]!;
  mockOpenIndex++;
  return picked;
}

export function mockConfig(): Config {
  return {
    engine: "provider",
    logoscode: { command: "", model: "", extraArgs: "" },
    providers: [
      { name: "Mock Provider", baseUrl: "https://mock.local", token: "mock", model: "mock-model", protocol: "anthropic" },
    ],
    activeIndex: 0,
    proxy: { mode: "system", url: "", bypass: "" },
    proxies: [],
    activeProxy: 0,
    modelProxy: "on",
    expandResults: false,
    resultFont: "",
    resultFontFallback: "",
    resultFontSize: 13,
    docFont: "",
    docFontFallback: "",
    docFontSize: DEFAULT_DOC_FONT_SIZE,
    docWidth: DEFAULT_DOC_WIDTH,
    codeTheme: "soft",
    theme: "auto",
    markStyle: "block",
    markColor: "",
    tabOrder: "time",
  };
}

/** The browser preview cannot enumerate installed fonts, so it offers the
 *  common ones the mock article flow is likely to exercise. */
export async function mockListFonts(): Promise<string[]> {
  return [
    "Arial",
    "Georgia",
    "Helvetica Neue",
    "Hiragino Sans GB",
    "Palatino",
    "PingFang SC",
    "Songti SC",
    "Times New Roman",
  ];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Streams a canned answer word by word, like the real API would. shouldStop
 *  lets a caller abort the mock generation the way closing a channel stops
 *  the Go service. */
export async function mockStream(
  kind: "translate" | "ask",
  onDelta: (s: string) => void,
  shouldStop?: () => boolean,
): Promise<void> {
  const words =
    kind === "translate"
      ? "注意 力 机制 允许 模型 在 生成 输出 的 每个 元素 时 ， 关注 输入 中 相关 的 部分 。"
      : [
          "（Mock 回答） 这段 内容 讲述 了 注意 力 机制 的 基本 原理 ：",
          "```python",
          "def attention(Q, K, V):",
          "    # 权重由数据学习得到",
          "    scores = Q @ K.T / math.sqrt(len(K))",
          "    weights = softmax(scores)",
          "    return weights @ V",
          "```",
          "通过 对 所有 输入 位置 计算 加权 和 ， 权重 由 数据 学习 得到 。",
          "$$\\mathrm{Attention}(Q,K,V)=\\mathrm{softmax}\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V$$",
        ].join(" ");
  for (const w of words.split(" ")) {
    await sleep(60);
    if (shouldStop?.()) return;
    onDelta(w);
  }
}
