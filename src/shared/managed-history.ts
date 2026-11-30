import { z } from "zod";

/** Versioned projected history. Native snapshot frames never use this WAN channel. */
export const MANAGED_HISTORY_VERSION = 1;
export const MANAGED_PAGE_ENTRIES = 100;
export const MANAGED_PAGE_BYTES = 256 * 1024;
export const MANAGED_EXPANDED_BYTES = 1024 * 1024;
export const MANAGED_BLOCK_BYTES = 16 * 1024;
export const MANAGED_CREDIT_BYTES = 2 * MANAGED_BLOCK_BYTES;
export const MANAGED_MAX_BLOCKS = 20;
export const MANAGED_WIRE_BYTES = 64 * 1024;
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const sessionId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/);
const encoded = z.string().min(1).max(48 * 1024).regex(/^[A-Za-z0-9_-]+$/);
export const managedPublicIdentitySchema = z.object({ agreement: z.string().min(1).max(512), signing: z.string().min(1).max(512) }).strict();
export type ManagedPublicIdentity = z.infer<typeof managedPublicIdentitySchema>;
export const managedBindingSchema = z.object({ pcId: sessionId, sessionId, publicationId: id, authorityId: id, keyEpoch: id }).strict();
export type ManagedBinding = z.infer<typeof managedBindingSchema>;
export const managedHistoryOfferSchema = managedBindingSchema.extend({ kind: z.literal("managed-history"), version: z.literal(1), expiresAt: z.string().datetime(), producer: managedPublicIdentitySchema }).strict();
export type ManagedHistoryOffer = z.infer<typeof managedHistoryOfferSchema>;
export const managedGrantSchema = z.object({ binding: managedBindingSchema, deviceId: id, device: managedPublicIdentitySchema, producer: managedPublicIdentitySchema, salt: encoded, iv: encoded, wrappedKey: encoded, canWrite: z.boolean(), signature: encoded }).strict();
export type ManagedGrant = z.infer<typeof managedGrantSchema>;
export const managedManifestSchema = z.object({ binding: managedBindingSchema, objectId: id, kind: z.enum(["page", "state", "body", "child", "result"]), blocks: z.number().int().min(1).max(MANAGED_MAX_BLOCKS), bytes: z.number().int().min(1).max(MANAGED_PAGE_BYTES + MANAGED_MAX_BLOCKS * 64), digest: z.string().regex(/^[a-f0-9]{64}$/), signature: encoded }).strict();
export type ManagedManifest = z.infer<typeof managedManifestSchema>;
export const managedBlockSchema = z.object({ index: z.number().int().min(0).max(MANAGED_MAX_BLOCKS - 1), data: encoded.max(24 * 1024) }).strict();
export type ManagedBlock = z.infer<typeof managedBlockSchema>;
export interface ManagedObject { manifest: ManagedManifest; blocks: ManagedBlock[] }
export const managedCommandSchema = z.object({ binding: managedBindingSchema, deviceId: id, requestId: id, kind: z.enum(["read", "action", "status"]), expiresAt: z.string().datetime(), iv: encoded, data: encoded, signature: encoded }).strict();
export type ManagedCommand = z.infer<typeof managedCommandSchema>;
export type ManagedRead = { op: "latest" } | { op: "before"; cursor: string } | { op: "body"; ref: string; offset: number } | { op: "child"; agentId: string; fromByte: number };
/** Per-voice native admission, not a room key or a reusable managed action capability. */
export const managedVoiceAuthorizationSchema = z.object({
  voiceId: id, principal: z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/),
  token: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/), expiresAt: z.string().datetime(),
}).strict();
export type ManagedVoiceAuthorization = z.infer<typeof managedVoiceAuthorizationSchema>;
export type ManagedAction = { op: "prompt"; text: string; images?: { type: "image"; data: string; mimeType: string }[] } | { op: "staged-action"; uploadId: string; digest: string } | { op: "voice-authorize"; voiceId: string; principal: string; deadline: string } | { op: "abort" } | { op: "respond"; reqId: number; value?: string } | { op: "agent"; agentId: string; command: "chat" | "kill" | "revive"; text?: string };
export type ManagedOperation = ManagedRead | { op: "action"; intentId: string; barrier: string; action: ManagedAction } | { op: "status"; intentId: string } | { op: "upload-part"; uploadId: string; index: number; total: number; bytes: string } | { op: "upload-status"; uploadId: string };
export interface ManagedDeferredBody { entryId: string; ref: string; bytes: number; reason: "deferred" | "native-omitted" }
export interface ManagedPage { kind: "page"; request: { op: "latest" } | { op: "before"; cursor: string }; generation: string; entries: unknown[]; previous: string | null; deferred: ManagedDeferredBody[] }
export interface ManagedState { kind: "state"; requestId: string; barrier: string; observedAt: string; ready: boolean; readOnly: boolean; snapshot: unknown }
/** target-closed requires questionReqId and the unattributed-closure code; it never confirms an answer value. */
export interface ManagedResult { kind: "result"; requestId: string; status: "accepted" | "confirmed" | "target-closed" | "unknown" | "rejected" | "not-dispatched"; code?: string; questionReqId?: number; upload?: { uploadId: string; have: number[] }; voiceAuthorization?: ManagedVoiceAuthorization }
export interface ManagedBody { kind: "body"; ref: string; offset: number; text: string; next: number | null }
export interface ManagedChild { kind: "child"; agentId: string; fromByte: number; text: string; newSize: number; error?: string }
export type ManagedPayload = ManagedPage | ManagedState | ManagedResult | ManagedBody | ManagedChild;
export const managedClientFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("attach"), offer: managedHistoryOfferSchema, deviceId: id, device: managedPublicIdentitySchema }).strict(),
  z.object({ type: z.literal("pair"), requestId: id }).strict(),
  z.object({ type: z.literal("request"), command: managedCommandSchema }).strict(),
  z.object({ type: z.literal("collect"), requestId: id }).strict(),
  z.object({ type: z.literal("want"), objectId: id, have: z.array(z.number().int().min(0).max(MANAGED_MAX_BLOCKS - 1)).max(MANAGED_MAX_BLOCKS) }).strict(),
  z.object({ type: z.literal("committed"), objectId: id, index: z.number().int().min(0).max(MANAGED_MAX_BLOCKS - 1) }).strict(),
  z.object({ type: z.literal("cancel"), requestId: id }).strict(),
]);
export type ManagedClientFrame = z.infer<typeof managedClientFrameSchema>;
export const managedServerFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("attached"), offer: managedHistoryOfferSchema, online: z.boolean(), grant: managedGrantSchema.nullable() }).strict(),
  z.object({ type: z.literal("grant"), grant: managedGrantSchema }).strict(),
  z.object({ type: z.literal("manifest"), requestId: id.optional(), manifest: managedManifestSchema }).strict(),
  z.object({ type: z.literal("queued"), requestId: id, expiresAt: z.string().datetime() }).strict(),
  z.object({ type: z.literal("block"), objectId: id, block: managedBlockSchema }).strict(),
  z.object({ type: z.literal("unavailable"), requestId: id.optional(), code: z.enum(["offline", "unpaired", "denied", "expired", "replaced", "capacity", "invalid", "cancelled", "unknown"]) }).strict(),
]);
export type ManagedServerFrame = z.infer<typeof managedServerFrameSchema>;
export const managedRuntimeRequestSchema = z.object({
  type: z.literal("managed_history_request"), requestId: id, binding: managedBindingSchema,
  deviceId: id, device: managedPublicIdentitySchema,
  operation: z.enum(["pair", "command", "cancel", "committed", "resume"]),
  command: managedCommandSchema.optional(), objectId: id.optional(),
  index: z.number().int().min(0).max(MANAGED_MAX_BLOCKS - 1).optional(),
  have: z.array(z.number().int().min(0).max(MANAGED_MAX_BLOCKS - 1)).max(MANAGED_MAX_BLOCKS).optional(),
}).strict().refine(value => value.operation !== "command" || value.command !== undefined)
  .refine(value => value.operation !== "committed" || value.objectId !== undefined && value.index !== undefined)
  .refine(value => value.operation !== "resume" || value.objectId !== undefined && value.have !== undefined);
export type ManagedRuntimeRequest = z.infer<typeof managedRuntimeRequestSchema>;
export const managedRuntimeEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("managed_history_offer"), offer: managedHistoryOfferSchema }).strict(),
  z.object({ type: z.literal("managed_history_withdraw"), binding: managedBindingSchema }).strict(),
  z.object({ type: z.literal("managed_history_event"), requestId: id, deviceId: id, frame: managedServerFrameSchema }).strict(),
]);
export type ManagedRuntimeEvent = z.infer<typeof managedRuntimeEventSchema>;

export interface ManagedSourceBinding { pcId: string; sessionId: string; instanceId: string; generation: number; nativeLink: string; hostInstanceId: string; hostGeneration: number }
export type ManagedSourceOperation = { op: "binding" } | { op: "branch"; before?: string; limit?: number } | { op: "body"; entryId: string; offset: number; limit?: number } | { op: "confirm-device"; fingerprint: string; deviceId: string; canWrite: boolean } | { op: "verify-input"; entryId: string; senderName: string; contentDigest: string } | { op: "voice-authorize"; binding: ManagedBinding; deviceId: string; voiceId: string; principal: string; deadline: string };
export interface ManagedSourceReply { ok: boolean; binding?: ManagedSourceBinding; generation?: string; entries?: unknown[]; previous?: string | null; deferred?: ManagedDeferredBody[]; entryId?: string; text?: string; next?: number | null; accepted?: boolean; matched?: boolean; code?: string; voiceAuthorization?: ManagedVoiceAuthorization }
export interface ManagedSourcePointer { version: 1; pcId: string; sessionId: string; instanceId: string; pid: number; endpoint: string; token: string }
export function sameManagedBinding(a: ManagedBinding, b: ManagedBinding): boolean { return a.pcId === b.pcId && a.sessionId === b.sessionId && a.publicationId === b.publicationId && a.authorityId === b.authorityId && a.keyEpoch === b.keyEpoch; }

/** Public binding digest used only with independent current-publication authorization. */
export async function managedRoomGeneration(binding: ManagedBinding): Promise<string> {
  const input = JSON.stringify([binding.pcId, binding.sessionId, binding.publicationId, binding.authorityId, binding.keyEpoch]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
