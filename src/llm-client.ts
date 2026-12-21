/**
 * Calls the Go LLM service (or the browser mock) and shapes the prompts it
 * receives. Each call returns a stream handle so the reader can stop a
 * generation and release the provider connection.
 */
import { Channel, isMyGo } from "mygo-runtime";
import { LLM, type Message } from "@/mygo";
import { mockStream } from "@/dev-mock";
import type { ResultItem } from "@/types";
import { fitConversation, fitPrompt } from "@/llm-context";

const inApp = isMyGo();

/** A running model request: its completion promise and a way to stop it. */
export interface LlmStream {
  promise: Promise<void>;
  cancel: () => void;
}

function mockLlmStream(kind: "translate" | "ask", onDelta: (s: string) => void): LlmStream {
  let stopped = false;
  const promise = mockStream(
    kind,
    (delta) => {
      if (!stopped) onDelta(delta);
    },
    () => stopped,
  );
  return {
    promise,
    cancel: () => {
      stopped = true;
    },
  };
}

function channelStream(
  call: (ch: Channel<string>) => Promise<void>,
  onDelta: (s: string) => void,
): LlmStream {
  const ch = new Channel<string>(onDelta);
  return {
    promise: call(ch),
    cancel: () => ch.close(),
  };
}

/** Streams a translation of a selected passage. */
export function llmTranslate(text: string, context: string, onDelta: (s: string) => void): LlmStream {
  if (!inApp) return mockLlmStream("translate", onDelta);
  return channelStream((ch) => LLM.translate(text, context, ch), onDelta);
}

/** Streams an ask answer for a whole conversation. */
export function llmAsk(history: Message[], onDelta: (s: string) => void): LlmStream {
  if (!inApp) return mockLlmStream("ask", onDelta);
  return channelStream((ch) => LLM.ask(history, ch), onDelta);
}

/** Streams a translation of a whole document's main body. */
export function llmTranslateDocument(text: string, onDelta: (s: string) => void): LlmStream {
  if (!inApp) return mockLlmStream("translate", onDelta);
  return channelStream((ch) => LLM.translateDocument(text, ch), onDelta);
}

/** Streams an answer about a whole document's main body. */
export function llmAskDocument(question: string, text: string, onDelta: (s: string) => void): LlmStream {
  if (!inApp) return mockLlmStream("ask", onDelta);
  return channelStream((ch) => LLM.askDocument(question, text, ch), onDelta);
}

/** The first user turn of an ask conversation: the selected text (or the
 *  document body) and the question about it. The paragraph around a
 *  selection rides along as context only; it is not part of the answer. */
export function askUserTurn(text: string, prompt: string, scope?: ResultItem["scope"], context?: string): string {
  const body = (scope === "document" ? "Document text" : "Selected text") + ":\n\n" + text;
  const around = context
    ? "\n\nSurrounding paragraph (context only; do not translate or quote it unless asked):\n\n" + context
    : "";
  return body + around + "\n\nQuestion or instruction:\n\n" + prompt;
}

function firstTurn(card: ResultItem): string {
  const prompt = card.kind === "translate" ? card.prompt || "Translate this text into Chinese." : (card.prompt ?? "");
  const source = card.kind === "translate" ? (card.sourceMarkup ?? card.sourceText) : card.sourceText;
  return askUserTurn(source, prompt, card.scope, card.contextText);
}

/** Rebuilds a card's conversation for the next follow-up. A translation
 *  seeds it with the instruction that produced it, so the model sees the
 *  source text, its surrounding paragraph, the translation and every
 *  earlier exchange. */
export function historyFromCard(card: ResultItem): Message[] {
  const msgs: Message[] = [{ role: "user", content: firstTurn(card) }];
  if (card.content) msgs.push({ role: "assistant", content: card.content });
  for (const turn of card.turns ?? []) {
    msgs.push({ role: "user", content: turn.prompt });
    if (turn.content) msgs.push({ role: "assistant", content: turn.content });
  }
  return msgs;
}

/** Rebuilds the conversation up to and including one follow-up turn, for
 *  retrying a failed turn without the later ones. */
export function historyForTurn(card: ResultItem, turnIndex: number): Message[] {
  const msgs: Message[] = [{ role: "user", content: firstTurn(card) }];
  if (card.content) msgs.push({ role: "assistant", content: card.content });
  const turns = card.turns ?? [];
  for (let i = 0; i < turnIndex; i++) {
    const turn = turns[i];
    if (!turn) break;
    msgs.push({ role: "user", content: turn.prompt });
    if (turn.content) msgs.push({ role: "assistant", content: turn.content });
  }
  const current = turns[turnIndex];
  if (current) msgs.push({ role: "user", content: current.prompt });
  return msgs;
}

/** Prepares the stream for a card's original request, applying the context
 *  budget and returning the note to show when it trimmed something. */
export function cardStreamPlan(card: ResultItem): {
  kind: "translate" | "ask";
  start: (onDelta: (s: string) => void) => LlmStream;
  note?: string;
} {
  if (card.kind === "translate") {
    const fitted = fitPrompt(card.sourceMarkup ?? card.sourceText, card.contextText ?? "");
    const source = fitted.text;
    const context = fitted.context;
    const document = card.scope === "document";
    return {
      kind: "translate",
      note: fitted.note,
      start: (onDelta) =>
        document ? llmTranslateDocument(source, onDelta) : llmTranslate(source, context, onDelta),
    };
  }
  if (card.scope === "document") {
    const fitted = fitPrompt(card.sourceText, "");
    const question = card.prompt ?? "";
    return {
      kind: "ask",
      note: fitted.note,
      start: (onDelta) => llmAskDocument(question, fitted.text, onDelta),
    };
  }
  const history: Message[] = [{ role: "user", content: firstTurn(card) }];
  const fitted = fitConversation(history);
  return {
    kind: "ask",
    note: fitted.note,
    start: (onDelta) => llmAsk(fitted.messages, onDelta),
  };
}

/** Prepares a follow-up turn from the card's conversation so far. */
export function followupPlan(card: ResultItem, prompt: string): {
  start: (onDelta: (s: string) => void) => LlmStream;
  note?: string;
} {
  const history = historyFromCard(card);
  history.push({ role: "user", content: prompt });
  const fitted = fitConversation(history);
  return {
    note: fitted.note,
    start: (onDelta) => llmAsk(fitted.messages, onDelta),
  };
}

/** Prepares retrying one failed follow-up turn. */
export function retryTurnPlan(card: ResultItem, turnIndex: number): {
  start: (onDelta: (s: string) => void) => LlmStream;
  note?: string;
} | null {
  const history = historyForTurn(card, turnIndex);
  if (history.length < 2) return null;
  const fitted = fitConversation(history);
  return {
    note: fitted.note,
    start: (onDelta) => llmAsk(fitted.messages, onDelta),
  };
}
