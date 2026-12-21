/**
 * Budgeting a request before it reaches the model. A whole-document ask or
 * a long follow-up conversation can carry far more text than the context
 * window accepts, and a provider rejects the whole request or bills for it.
 * These helpers estimate size, keep the source and the most recent turns,
 * and trim what no longer fits, reporting when they did so the card can say
 * that it covers a shortened input.
 */
import type { Message } from "@/mygo";

/** The input budget per request, in roughly estimated tokens. It leaves
 *  room for the answer's 8192-token cap on the common 32k+ models. */
export const LLM_CONTEXT_BUDGET_TOKENS = 32000;

/** Minimum useful slice for any one message. */
const MIN_MESSAGE_TOKENS = 64;

/** The marker left where text was cut. */
const TRUNCATION_MARKER = "\n\n…（内容过长，已按上下文预算截断）…\n\n";

const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

/** estimateTokens approximates a text's token count: CJK characters are
 *  about one token each, while the rest is counted as four characters a
 *  token. It is deliberately cheap and only guides the budget. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(CJK) ?? []).length;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

/** truncateText keeps the head and tail of a text within maxTokens, marking
 *  the cut in the middle. The tail matters: prompts put their instruction
 *  after the source text. */
export function truncateText(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return "";
  const total = estimateTokens(text);
  if (total <= maxTokens) return text;
  const markerTokens = estimateTokens(TRUNCATION_MARKER);
  const avail = Math.max(1, maxTokens - markerTokens);
  const keepChars = Math.max(2, Math.floor((text.length * avail) / total * 0.96));
  const headChars = Math.ceil(keepChars * 0.7);
  const tailChars = Math.max(0, keepChars - headChars);
  const head = text.slice(0, headChars);
  const tail = tailChars > 0 ? text.slice(-tailChars) : "";
  return head + TRUNCATION_MARKER + tail;
}

export interface FitConversationResult {
  messages: Message[];
  truncated: boolean;
  droppedTurns: number;
  note?: string;
}

/** fitConversation trims a conversation to the token budget while keeping
 *  the original source (the first turn, shortened if needed), the main
 *  answer, the recent turns and the latest user prompt. Older turns are
 *  dropped whole so the exchange stays coherent. */
export function fitConversation(
  history: Message[],
  budget: number = LLM_CONTEXT_BUDGET_TOKENS,
): FitConversationResult {
  if (history.length === 0) return { messages: [], truncated: false, droppedTurns: 0 };
  const copy = history.map((m) => ({ role: m.role, content: m.content }));
  if (copy.length === 1) {
    const only = copy[0]!;
    const trimmed = truncateText(only.content, budget);
    const truncated = trimmed !== only.content;
    return {
      messages: [{ role: only.role, content: trimmed }],
      truncated,
      droppedTurns: 0,
      note: truncated ? budgetNote(budget) : undefined,
    };
  }

  let truncated = false;
  let droppedTurns = 0;
  let remaining = budget;

  // The latest prompt is the one the model must answer; keep it even if it
  // has to be shortened, but leave most of the budget for context.
  const latest = copy[copy.length - 1]!;
  const latestCap = Math.max(MIN_MESSAGE_TOKENS, Math.floor(budget * 0.35));
  const latestText = truncateText(latest.content, latestCap);
  if (latestText !== latest.content) truncated = true;
  latest.content = latestText;
  remaining -= estimateTokens(latestText);

  const first = copy[0]!;
  const firstCap = Math.max(MIN_MESSAGE_TOKENS, Math.floor(remaining * 0.35));
  const firstText = truncateText(first.content, Math.min(firstCap, remaining));
  if (firstText !== first.content) truncated = true;
  first.content = firstText;
  remaining -= estimateTokens(firstText);

  const rest = copy.slice(1, -1);
  let mainAssistant: Message | null = null;
  let turnMessages = rest;
  if (rest.length > 0 && rest[0]!.role === "assistant") {
    mainAssistant = { role: rest[0]!.role, content: rest[0]!.content };
    turnMessages = rest.slice(1);
  }

  if (mainAssistant) {
    const cap = Math.max(0, Math.floor(remaining * 0.25));
    if (cap > 0) {
      const text = truncateText(mainAssistant.content, cap);
      if (text !== mainAssistant.content) truncated = true;
      mainAssistant.content = text;
      remaining -= estimateTokens(text);
    } else {
      mainAssistant = null;
    }
  }

  // Group the remaining turns into exchanges (user + optional assistant)
  // and keep them newest first while they fit.
  const groups: Message[][] = [];
  for (let i = turnMessages.length - 1; i >= 0; i--) {
    const current = turnMessages[i]!;
    const prev = i > 0 ? turnMessages[i - 1]! : null;
    if (prev && prev.role === "user" && current.role === "assistant") {
      groups.push([prev, current]);
      i--;
    } else {
      groups.push([current]);
    }
  }
  groups.reverse();
  const keptGroups: Message[][] = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i]!;
    const cost = group.reduce((sum, m) => sum + estimateTokens(m.content), 0);
    if (cost <= remaining) {
      keptGroups.unshift(group);
      remaining -= cost;
    } else {
      truncated = true;
      droppedTurns += group.filter((m) => m.role === "user").length || 1;
      // Older groups are even further from the current question; drop them.
      for (let j = i - 1; j >= 0; j--) {
        const older = groups[j]!;
        droppedTurns += older.filter((m) => m.role === "user").length || 1;
      }
      break;
    }
  }

  const messages: Message[] = [first];
  if (mainAssistant && mainAssistant.content) messages.push(mainAssistant);
  for (const group of keptGroups) messages.push(...group);
  messages.push(latest);
  return {
    messages,
    truncated,
    droppedTurns,
    note: truncated ? budgetNote(budget) : undefined,
  };
}

function budgetNote(budget: number): string {
  return `上下文较长，已按约 ${budget.toLocaleString()} tokens 的预算截断部分原文或历史；回答可能只覆盖保留的部分。`;
}

export interface FitPromptResult {
  text: string;
  context: string;
  truncated: boolean;
  note?: string;
}

/** fitPrompt budgets one request made of a source text and an optional
 *  surrounding paragraph. The paragraph gets a bounded share so the main
 *  text keeps most of the room. */
export function fitPrompt(
  text: string,
  context = "",
  budget: number = LLM_CONTEXT_BUDGET_TOKENS,
): FitPromptResult {
  let ctx = context;
  let truncated = false;
  if (ctx) {
    const ctxCap = Math.max(MIN_MESSAGE_TOKENS, Math.floor(budget * 0.15));
    const trimmed = truncateText(ctx, ctxCap);
    if (trimmed !== ctx) truncated = true;
    ctx = trimmed;
  }
  const remaining = Math.max(MIN_MESSAGE_TOKENS, budget - estimateTokens(ctx));
  const body = truncateText(text, remaining);
  if (body !== text) truncated = true;
  return {
    text: body,
    context: ctx,
    truncated,
    note: truncated ? budgetNote(budget) : undefined,
  };
}
