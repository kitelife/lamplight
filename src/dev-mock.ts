/**
 * Browser-mode stand-ins for the Go services, active when the page runs in a
 * plain browser or webview (not inside the app), so the reading flow can be
 * exercised without MyGo. They answer only the explicit mock URLs; real URLs
 * are never hijacked.
 */
import type { Config } from "@/mygo";

export interface FetchedDoc {
  url: string;
  html: string;
  title: string;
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

export async function mockOpenPDF(): Promise<string> {
  await sleep(200);
  return "/mock/sample.pdf";
}

export async function mockReadPDF(path: string): Promise<string> {
  await sleep(300);
  if (path !== "/mock/sample.pdf") throw new Error(`mock: no such file: ${path}`);
  return samplePdfBase64();
}

export async function mockOpenHTML(): Promise<string> {
  await sleep(200);
  return "/mock/sample.html";
}

export async function mockReadHTML(path: string): Promise<FetchedDoc> {
  await sleep(300);
  if (path !== "/mock/sample.html") throw new Error(`mock: no such file: ${path}`);
  return { url: "mock://local/sample.html", html: sampleArticle, title: "The Lamplight Sample Article" };
}

/** The PDF the browser-mode mock "opens", so the Open PDF button works there too. */
export const MOCK_PDF_PATH = "/mock/sample.pdf";

export function mockConfig(): Config {
  return {
    engine: "provider",
    logoscode: { command: "", model: "" },
    providers: [
      { name: "Mock Provider", baseUrl: "https://mock.local", token: "mock", model: "mock-model" },
    ],
    activeIndex: 0,
    proxy: { mode: "system", url: "", bypass: "" },
    expandResults: false,
    resultFont: "",
    resultFontFallback: "",
    resultFontSize: 13,
    codeTheme: "soft",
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

/** Streams a canned answer word by word, like the real API would. */
export async function mockStream(kind: "translate" | "ask", onDelta: (s: string) => void): Promise<void> {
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
        ].join(" ");
  for (const w of words.split(" ")) {
    await sleep(60);
    onDelta(w);
  }
}
