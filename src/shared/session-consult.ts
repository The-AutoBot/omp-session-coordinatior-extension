import { z } from "zod";
import { automaticAnswerSchema } from "./sentinel-correction";
import { windowOperationSchema, windowResultSchema } from "./session-window";
const sessionId = z.string().min(1).max(200).refine(value => value !== "*");
const index = z.number().int().nonnegative();
const coordinatorOperations = [
 z.object({ kind:z.literal('history'),entryIndex:index.default(0),offset:index.default(0),throughEntryCount:index.optional() }).strict(),
 z.object({ kind:z.literal('question'),question:z.string().min(1).max(16_000) }).strict(),
] as const;
const coordinatorOperationSchema = z.discriminatedUnion('kind', coordinatorOperations);
export const inspectOperationSchema = z.discriminatedUnion('kind', [...coordinatorOperations, automaticAnswerSchema]);
export const inspectResultSchema = z.discriminatedUnion('kind',[
 z.object({ kind: z.literal('prepare_automatic_answer'), sessionId }).strict(),
 z.object({kind:z.literal('history'),sessionId,throughEntryCount:index,entryIndex:index,offset:index,text:z.string().max(32_000),next:z.object({entryIndex:index,offset:index}).strict().nullable()}).strict(),
 z.object({kind:z.literal('answer'),sessionId,text:z.string().max(256_000)}).strict(),
 z.object({kind:z.literal('error'),code:z.enum(['unsupported_host','unavailable','cancelled','invalid_cursor','question_failed','answer_too_large','expired'])}).strict(),
]);
/** The broker's own reads. Coordinators and Manager tools cannot ask for a window. */
export const hostInspectResultSchema = z.discriminatedUnion('kind',[...inspectResultSchema.options,windowResultSchema]);
export const inspectClientRequestSchema=z.object({type:z.literal('session_inspect'),requestId:z.string().uuid(),to:sessionId,operation:coordinatorOperationSchema}).strict();
export const inspectClientResultSchema=z.object({type:z.literal('session_inspect_result'),requestId:z.string().uuid(),result:hostInspectResultSchema}).strict();
export const inspectCancelSchema=z.object({type:z.literal('session_inspect_cancel'),requestId:z.string().uuid()}).strict();
export const inspectHostRequestSchema=z.object({type:z.literal('session_inspect_request'),requestId:z.string().uuid(),operation:z.discriminatedUnion('kind',[...inspectOperationSchema.options,windowOperationSchema])}).strict();
export const inspectResponseSchema=z.object({type:z.literal('session_inspect_response'),requestId:z.string().uuid(),result:inspectResultSchema}).strict();
export type InspectOperation=z.infer<typeof inspectOperationSchema>;
export type InspectResult=z.infer<typeof inspectResultSchema>;
export type HostInspectOperation=z.infer<typeof inspectHostRequestSchema>["operation"];
export type HostInspectResult=z.infer<typeof hostInspectResultSchema>;
