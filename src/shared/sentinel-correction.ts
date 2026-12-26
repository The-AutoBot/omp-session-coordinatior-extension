import { z } from 'zod';

export const routineAnswerPolicy = 'routine-only-v1';
export const automaticAnswerSchema = z.object({
 kind: z.literal('prepare_automatic_answer'), policy: z.literal(routineAnswerPolicy), toolCallId: z.string().min(1).max(512),
 values: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.union([z.string().max(128), z.array(z.string().min(1).max(128)).length(1)])),
 expiresAt: z.number().int().positive(),
 field: z.object({name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), stage: z.enum(['armed', 'sent'])}).strict().optional(),
}).strict();

export const sentinelCorrectionStatusSchema = z.enum(['context_admitted', 'expired', 'cancelled', 'unavailable', 'unsupported_host']);
export const sentinelCorrectionRequestSchema = z.object({
  type: z.literal('sentinel_correction_request'), requestId: z.string().uuid(),
  sessionId: z.string().min(1).max(200), instanceId: z.string().uuid(),
  text: z.string().min(1).max(16_000), expiresAt: z.number().int().positive(),
}).strict();
export const sentinelCorrectionCancelSchema = z.object({ type: z.literal('sentinel_correction_cancel'), requestId: z.string().uuid() }).strict();
export const sentinelCorrectionResultSchema = z.object({
  type: z.literal('sentinel_correction_result'), requestId: z.string().uuid(),
  status: sentinelCorrectionStatusSchema,
}).strict();
export type SentinelCorrectionRequest = z.infer<typeof sentinelCorrectionRequestSchema>;
export type SentinelCorrectionStatus = z.infer<typeof sentinelCorrectionStatusSchema>;
