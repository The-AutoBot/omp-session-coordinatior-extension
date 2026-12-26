import { z } from "zod";

/** One page of a session's conversation in [from,to), newest rows first. Only extensions that announce it get this request. */
export const WINDOW_PAGE_ROWS = 100;
export const WINDOW_PAGE_CHARS = 64_000;
export const WINDOW_ROW_CHARS = 8_000;
const epoch = z.number().int().nonnegative();
const rowId = z.string().min(1).max(200);
export const windowOperationSchema = z.object({ kind: z.literal("window"), from: epoch, to: epoch, limit: z.number().int().min(1).max(WINDOW_PAGE_ROWS), before: rowId.optional() }).strict();
export const windowResultSchema = z.object({ kind: z.literal("window"), sessionId: z.string().min(1).max(200),
  rows: z.array(z.object({ at: epoch, text: z.string().max(WINDOW_ROW_CHARS) }).strict()).max(WINDOW_PAGE_ROWS),
  before: rowId.nullable(), partial: z.boolean() }).strict();
export type WindowOperation = z.infer<typeof windowOperationSchema>;
export type WindowResult = z.infer<typeof windowResultSchema>;

type Row = Record<string, any>;
/** Journal rows of these types hold the conversation; other typed rows are the host's own state. */
const CONVERSATION = new Set(["message", "custom_message", "compaction", "branch_summary"]);
export const isConversation = (type: unknown): boolean => typeof type !== "string" || CONVERSATION.has(type);
export function rowTime(row: Row): number {
  const at = typeof row.timestamp === "number" ? row.timestamp : typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
  return Number.isSafeInteger(at) && at >= 0 ? at : NaN;
}
/** What a person would read of one row, without model signatures and most tool output. Empty when there is nothing to read. */
export function readableRow(row: Row): { text: string; clipped: boolean } {
  let clipped = false;
  const clip = (text: string, max: number) => {
    if (text.length <= max) return text;
    clipped = true;
    return text.slice(0, max - 1) + "\u2026";
  };
  const read = (content: unknown, max: number): string => {
    if (typeof content === "string") return clip(content, max);
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") parts.push(clip(block.text, max));
      else if (block?.type === "image") parts.push("[image]");
      else if (block?.type === "toolCall") parts.push(`[${block.name}] ${clip(typeof block.intent === "string" ? block.intent : JSON.stringify(block.arguments) ?? "", 200)}`);
    }
    return parts.filter(part => part.trim()).join("\n");
  };
  let text: string;
  if (row.type === "message" && row.message && typeof row.message === "object") {
    const { role, toolName, isError, content, command, errorMessage } = row.message;
    const body = read(content ?? command, role === "toolResult" ? 200 : 2000) || (typeof errorMessage === "string" ? `stopped: ${clip(errorMessage, 200)}` : "");
    text = body && (role === "toolResult" ? `${toolName} ${isError ? "failed" : "result"}: ${body}` : `${role}: ${body}`);
  } else if (row.type === "custom_message") {
    const body = row.display === false ? "" : read(row.content, 2000);
    text = body && `${row.customType}: ${body}`;
  } else if (typeof row.summary === "string") text = `${row.type}: ${clip(row.summary, 2000)}`;
  else text = JSON.stringify(row);
  return { text: clip(text, WINDOW_ROW_CHARS), clipped };
}
