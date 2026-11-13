/**
 * Prism, loaded lazily with a curated set of languages: the first settled
 * code block pays the load, the rest reuse the instance. Core is told
 * `manual` before it runs, so it never highlights the page on its own;
 * the language components reach core through the window global it sets,
 * so each import waits for the one before it.
 */
import type { Languages } from "prismjs";

type Prism = { languages: Languages; highlightElement: (element: Element) => void };

/** Names Prism does not define but fences often carry. */
const ALIASES: Record<string, string> = {
  golang: "go",
  "c++": "cpp",
  "c#": "csharp",
  "f#": "fsharp",
  golang1: "go",
};

let prismPromise: Promise<Prism> | null = null;

/** loadPrism imports core (manual) and the language set, in order. */
function loadPrism(): Promise<Prism> {
  prismPromise ??= (async () => {
    (window as { Prism?: unknown }).Prism = { manual: true };
    const prism = (await import("prismjs")).default as Prism;
    // The order matters: a component's grammar leans on the ones before it.
    await import("prismjs/components/prism-markup-templating");
    await import("prismjs/components/prism-json");
    await import("prismjs/components/prism-bash");
    await import("prismjs/components/prism-shell-session");
    await import("prismjs/components/prism-yaml");
    await import("prismjs/components/prism-toml");
    await import("prismjs/components/prism-ini");
    await import("prismjs/components/prism-diff");
    await import("prismjs/components/prism-sql");
    await import("prismjs/components/prism-docker");
    await import("prismjs/components/prism-graphql");
    await import("prismjs/components/prism-makefile");
    await import("prismjs/components/prism-nginx");
    await import("prismjs/components/prism-lua");
    await import("prismjs/components/prism-perl");
    await import("prismjs/components/prism-r");
    await import("prismjs/components/prism-powershell");
    await import("prismjs/components/prism-protobuf");
    await import("prismjs/components/prism-markdown");
    await import("prismjs/components/prism-python");
    await import("prismjs/components/prism-go");
    await import("prismjs/components/prism-rust");
    await import("prismjs/components/prism-ruby");
    await import("prismjs/components/prism-java");
    await import("prismjs/components/prism-c");
    await import("prismjs/components/prism-cpp");
    await import("prismjs/components/prism-objectivec");
    await import("prismjs/components/prism-csharp");
    await import("prismjs/components/prism-kotlin");
    await import("prismjs/components/prism-swift");
    await import("prismjs/components/prism-fsharp");
    await import("prismjs/components/prism-php");
    await import("prismjs/components/prism-typescript");
    await import("prismjs/components/prism-jsx");
    await import("prismjs/components/prism-tsx");
    return prism;
  })();
  return prismPromise;
}

/** The language of a code element: its `language-…` class, resolved to a
 *  grammar Prism knows; unknown languages stay plain, without a warning. */
function grammarOf(prism: Prism, el: Element) {
  const cls = [...el.classList].find((c) => c.startsWith("language-"));
  const lang = cls ? cls.replace("language-", "").toLowerCase() : "";
  const name = ALIASES[lang] ?? lang;
  return name ? prism.languages[name] : undefined;
}

/** highlightCodeBlocks colors every fenced code block under root, once
 *  Prism and its languages have loaded; unresolvable blocks stay as they
 *  are. */
export function highlightCodeBlocks(root: ParentNode): void {
  const blocks = [...root.querySelectorAll<HTMLElement>("pre > code[class*='language-']")];
  if (blocks.length === 0) return;
  void loadPrism().then((prism) => {
    for (const el of blocks) {
      if (el.isConnected && grammarOf(prism, el)) prism.highlightElement(el);
    }
  });
}
