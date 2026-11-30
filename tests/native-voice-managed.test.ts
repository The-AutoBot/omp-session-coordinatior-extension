import { afterEach, describe, expect, it } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { NativeHostVoice } from "../src/extension/native-voice";
import { voiceHostCommandSchema, type NativeVoiceBinding, type VoiceHostEvent } from "../src/shared/protocol";
import { managedRoomGeneration, sameManagedBinding } from "../src/shared/managed-history";

const hosts: NativeHostVoice[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.close("closed"); });
async function fixture() {
  const binding = { pcId: "fixture-pc", sessionId: "session-one", publicationId: "publication-one", authorityId: "authority-one", keyEpoch: "epoch-one" };
  const deadline = Date.now() + 40_000;
  const claim: NativeVoiceBinding = { voiceId: randomUUID(), bindingGeneration: randomUUID(), pcId: binding.pcId, sessionId: binding.sessionId,
    roomDigest: await managedRoomGeneration(binding), ownerKey: "a".repeat(64), deadline,
    managed: { binding, deviceId: "device-one", principal: "b".repeat(64), token: randomBytes(32).toString("base64url"), expiresAt: new Date(deadline).toISOString() } };
  const events: VoiceHostEvent[] = [];
  const submitted: { customType: string; content: string; details: unknown }[] = [];
  let identity: { pcId: string; sessionId: string; roomLink: string | null } | null = { pcId: claim.pcId, sessionId: claim.sessionId, roomLink: null };
  let admitted = true;
  const tokens = new Set([claim.managed!.token]);
  const verify = (value: NativeVoiceBinding) => admitted && !!identity && identity.pcId === value.pcId && identity.sessionId === value.sessionId &&
    value.voiceId === claim.voiceId && value.bindingGeneration === claim.bindingGeneration && value.deadline > Date.now() &&
    !!value.managed && tokens.has(value.managed.token) && value.managed.principal === claim.managed!.principal &&
    value.managed.deviceId === claim.managed!.deviceId && sameManagedBinding(value.managed.binding, binding) && value.deadline <= Date.parse(value.managed.expiresAt);
  // Public extension effect seam records queued messages; no native agent/provider is invoked.
  const pi = { sendMessage: (message: { customType: string; content: string; details: unknown }) => submitted.push(message) } as unknown as ExtensionAPI;
  const host = new NativeHostVoice({ pi, identity: () => identity, publish: event => events.push(event), isManagedCurrent: verify, verifyManaged: async value => verify(value) });
  hosts.push(host);
  return { host, claim, events, submitted, tokens, set admitted(value: boolean) { admitted = value; }, set identity(value: typeof identity) { identity = value; } };
}

describe("managed native voice admission", () => {
  it("admits an exact runtime-token claim without a public room and preserves delegation observation/final ownership", async () => {
    const f = await fixture();
    await f.host.handle(voiceHostCommandSchema.parse({ type: "voice_bind", ...f.claim }));
    expect(f.events.map(event => event.event)).toEqual(["bound"]);
    expect(f.events[0]?.authorizationDigest).toBe(createHash("sha256").update(f.claim.managed!.token).digest("hex"));
    await f.host.handle({ type: "voice_delegate", voiceId: f.claim.voiceId, bindingGeneration: f.claim.bindingGeneration, delegationId: "delegation-one", delegationGeneration: 1, text: "Own this scoped task" });
    expect(f.submitted).toHaveLength(1);
    const queued = { role: "custom", ...f.submitted[0]! };
    expect(await f.host.filterContext([queued])).toEqual([queued]);
    await f.host.messageStart(queued);
    await f.host.messageEnd({ role: "assistant", content: [{ type: "text", text: "Scoped result" }], stopReason: "stop" });
    await f.host.agentEnd({ willContinue: false });
    expect(f.events.map(event => event.event)).toEqual(["bound", "observed", "final"]);
    expect(f.events.at(-1)?.text).toBe("Scoped result");
  });
  it("denies wrong device/principal/token/publication/voice and does not replace an admitted voice with an unproved bind", async () => {
    const f = await fixture();
    const managed = f.claim.managed!;
    for (const wrong of [
      { ...f.claim, voiceId: randomUUID() },
      { ...f.claim, managed: { ...managed, deviceId: "device-two" } },
      { ...f.claim, managed: { ...managed, principal: "c".repeat(64) } },
      { ...f.claim, managed: { ...managed, token: randomBytes(32).toString("base64url") } },
      { ...f.claim, managed: { ...managed, binding: { ...managed.binding, publicationId: "replacement" } } },
    ]) await f.host.handle({ type: "voice_bind", ...wrong });
    expect(f.events).toEqual([]); expect(f.submitted).toEqual([]);
    await f.host.handle({ type: "voice_bind", ...f.claim });
    await f.host.handle({ type: "voice_bind", ...f.claim, managed: { ...managed, token: randomBytes(32).toString("base64url") } });
    expect(f.events.map(event => event.event)).toEqual(["bound", "unavailable"]);
    expect(f.submitted).toEqual([]);
  });
  it("fences queued provider context and final output after authority revocation or root session replacement", async () => {
    const f = await fixture();
    await f.host.handle({ type: "voice_bind", ...f.claim });
    await f.host.handle({ type: "voice_delegate", voiceId: f.claim.voiceId, bindingGeneration: f.claim.bindingGeneration, delegationId: "delegation-one", delegationGeneration: 1, text: "Scoped task" });
    const queued = { role: "custom", ...f.submitted[0]! };
    f.admitted = false;
    expect(await f.host.filterContext([queued, { role: "user", content: "local input" }])).toEqual([{ role: "user", content: "local input" }]);
    await f.host.messageEnd({ role: "assistant", content: [{ type: "text", text: "Must not publish" }], stopReason: "stop" });
    await f.host.agentEnd({ willContinue: false });
    expect(f.events.some(event => event.event === "final")).toBe(false);
    f.admitted = true; f.identity = { pcId: f.claim.pcId, sessionId: "replacement-session", roomLink: null };
    await f.host.handle({ type: "voice_bind", ...f.claim });
    expect(f.events.filter(event => event.event === "bound")).toHaveLength(1);
  });
  it("requires a fresh signed-token handover on renewal and keeps old authority valid while the fresh token is minted", async () => {
    const f = await fixture();
    await f.host.handle({ type: "voice_bind", ...f.claim });
    const next = { ...f.claim.managed!, token: randomBytes(32).toString("base64url"), expiresAt: new Date(Date.now() + 44_000).toISOString() };
    f.tokens.add(next.token);
    expect(await f.host.filterContext([{ role: "user", content: "unchanged" }])).toHaveLength(1);
    await f.host.handle({ type: "voice_renew", voiceId: f.claim.voiceId, bindingGeneration: f.claim.bindingGeneration, deadline: Date.parse(next.expiresAt), managed: next });
    expect(f.events.at(-1)?.event).toBe("bound");
    expect(f.events.at(-1)?.authorizationDigest).toBe(createHash("sha256").update(next.token).digest("hex"));
    expect(f.events.at(-1)?.authorizationDigest).not.toBe(f.events[0]?.authorizationDigest);
    f.tokens.delete(f.claim.managed!.token);
    await f.host.handle({ type: "voice_delegate", voiceId: f.claim.voiceId, bindingGeneration: f.claim.bindingGeneration, delegationId: "renewed-delegation", delegationGeneration: 1, text: "After renewal" });
    expect(f.submitted).toHaveLength(1);
    await f.host.handle({ type: "voice_renew", voiceId: f.claim.voiceId, bindingGeneration: f.claim.bindingGeneration, deadline: Date.parse(next.expiresAt), managed: next });
    expect(f.events.at(-1)?.code).toBe("room_changed");
  });
  it("preserves legacy room-digest admission synchronously and rejects a mismatched legacy digest", () => {
    const events: VoiceHostEvent[] = [];
    const room = "https://public.example.test/#legacy-fixture";
    const host = new NativeHostVoice({ pi: {} as ExtensionAPI, identity: () => ({ pcId: "fixture-pc", sessionId: "session-one", roomLink: room }), publish: event => events.push(event) });
    hosts.push(host);
    const command = { type: "voice_bind" as const, voiceId: randomUUID(), bindingGeneration: randomUUID(), pcId: "fixture-pc", sessionId: "session-one", ownerKey: "a".repeat(64), deadline: Date.now() + 40_000, roomDigest: "0".repeat(64) };
    host.handle(command); expect(events).toEqual([]);
    host.handle({ ...command, roomDigest: createHash("sha256").update(room).digest("hex") });
    expect(events.map(event => event.event)).toEqual(["bound"]);
    expect(events[0]?.authorizationDigest).toBeUndefined();
  });
});
