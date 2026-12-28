import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createServer, connect } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as childProcess from "node:child_process";
import { establishWindowsPrivatePath } from "../src/extension/managed-windows-security";
import type { ExtensionContext, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { ManagedHistorySource, managedNativeRelay } from "../src/extension/managed-history-source";
import type { RegistryRoom } from "../src/extension/collab-registry";
import type { ManagedSourcePointer, ManagedSourceReply } from "../src/shared/managed-history";
import { fingerprintInput } from "../src/shared/collab-input-receipts";
import type { NativeVoiceBinding } from "../src/shared/protocol";
import { managedRoomGeneration } from "../src/shared/managed-history";

const execute = promisify(execFile);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture() {
  const temporary = await mkdtemp(join(tmpdir(), "managed-source-owned-"));
  cleanup.push(() => rm(temporary, { recursive: true, force: true }));
  // A canonical state root may exceed AF_UNIX sun_path; IPC must still use the private short directory.
  const root = process.platform === "win32" ? temporary : join(temporary, "long-private-state-root-".repeat(6));
  if (root !== temporary) await mkdir(root, { mode: 0o700 });
  if (process.platform === "win32") establishWindowsPrivatePath(root, true);
  const directory = join(root, "managed-history");
  await mkdir(directory, { mode: 0o700 });
  const listener = createServer(socket => socket.destroy());
  const listening = Promise.withResolvers<void>();
  listener.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  cleanup.push(async () => { listener.close(); });
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("fixture-address");
  const relayOrigin = `ws://127.0.0.1:${address.port}`;
  const runtime = { version: 1, pcId: "fixture-pc", pid: process.pid, instanceId: "runtime-one", relayOrigin };
  await writeFile(join(directory, "runtime.json"), JSON.stringify(runtime), { mode: 0o600 });
  const nativeLink = `https://collab.example.test/#${relayOrigin}/r/fixture-room.${Buffer.alloc(48, 1).toString("base64url")}`;
  let branch = Array.from({ length: 250 }, (_, i) => ({ id: `entry-${i}`, parentId: i ? `entry-${i - 1}` : null,
    timestamp: "2026-01-01T00:00:00.000Z", type: "custom_message", customType: "fixture", content: `body-${i}`, details: {} })) as SessionEntry[];
  let bodyRevision: number | undefined = 0;
  let room: RegistryRoom | null = { host: { instanceId: "host-one", generation: 1, sessionId: "session-one", connected: true, access: "control", inputRequired: false }, url: nativeLink };
  const ctx = { mode: "tui", hasUI: true, ui: {
    confirm: () => { throw Error("Managed history source must not request device approval"); },
    select: () => { throw Error("Managed history source must not request device approval"); } },
    sessionManager: { getSessionId: () => "session-one", getBranch: () => branch.slice(), get bodyRevision() { return bodyRevision; },
      getEntries: () => { throw new Error("Off-branch catalogue must not be read"); },
      getEntry: (id: string) => branch.find(entry => entry.id === id) } } as unknown as ExtensionContext;
  let binding: { pcId: string; sessionId: string; instanceId: string; generation: number; ctx: ExtensionContext } | null = { pcId: "fixture-pc", sessionId: "session-one", instanceId: "extension-one", generation: 1, ctx };
  let discoveryPause: Promise<void> | undefined;
  let discoveryEntered: (() => void) | undefined;
  const source = new ManagedHistorySource({ root, binding: () => binding, discover: async () => {
    discoveryEntered?.();
    await discoveryPause;
    return room;
  } });
  cleanup.push(async () => { source.close(); });
  expect(await source.start(nativeLink)).toBe(true);
  const pointer = JSON.parse(await readFile(join(directory, "sources", "extension-one.json"), "utf8")) as ManagedSourcePointer;
  async function request(operation: object, token = pointer.token): Promise<ManagedSourceReply | null> {
    const result = Promise.withResolvers<ManagedSourceReply | null>();
    const socket = connect({ path: pointer.endpoint, signal: AbortSignal.timeout(30_000) });
    let text = "";
    socket.on("connect", () => socket.write(JSON.stringify({ version: 1, token, requestId: "request-one", operation }) + "\n"));
    socket.on("data", chunk => { text += chunk.toString(); });
    socket.on("error", result.reject);
    socket.on("end", () => result.resolve(text ? JSON.parse(text).result : null));
    return result.promise;
  }
  return { source, pointer, request, runtime, directory, root, nativeLink,
    get branch() { return branch; }, set branch(value: SessionEntry[]) { branch = value; },
    set bodyRevision(value: number | undefined) { bodyRevision = value; },
    get room() { return room; }, set room(value: RegistryRoom | null) { room = value; },
    pauseDiscovery(pause: Promise<void>) {
      discoveryPause = pause;
      const entered = Promise.withResolvers<void>();
      discoveryEntered = entered.resolve;
      return entered.promise;
    },
    detach() { binding = null; } };
}

describe("private managed canonical history source", () => {
  it("recognizes local native links without broadening the legacy public parser", () => {
    const secret = Buffer.alloc(48, 1).toString("base64url");
    expect(managedNativeRelay(`https://example.test/#ws://127.0.0.1:4567/r/fixture-room.${secret}`)).toBe("ws://127.0.0.1:4567");
    expect(managedNativeRelay(`https://example.test/#wss://public.test/r/fixture-room.${secret}`)).toBeNull();
    expect(managedNativeRelay(`https://example.test/#ws://10.0.0.1:4567/r/fixture-room.${secret}`)).toBeNull();
    expect(managedNativeRelay("https://example.test/#ws://127.0.0.1:4567/r/fixture-room")).toBeNull();
  });
  it("serves latest100 then exclusive before100 from the branch through authenticated JSONL IPC", async () => {
    const f = await fixture();
    const latest = (await f.request({ op: "branch" }))!;
    expect(latest, "Authenticated IPC must return a canonical page").not.toBeNull();
    expect(latest.ok).toBe(true);
    expect(await f.request({ op: "branch" })).toEqual(latest);
    expect(latest.entries?.map(entry => entry && typeof entry === "object" && "id" in entry ? entry.id : null)).toEqual(f.branch.slice(150).map(entry => entry.id));
    const before = (await f.request({ op: "branch", before: latest.previous }))!;
    expect(before.entries?.map(entry => entry && typeof entry === "object" && "id" in entry ? entry.id : null)).toEqual(f.branch.slice(50, 150).map(entry => entry.id));
    expect(await f.request({ op: "branch", before: latest.previous })).toEqual(before);
    expect(before.binding?.nativeLink).toBe(f.room!.url!);
    expect(await f.request({ op: "binding" }, "x".repeat(43))).toBeNull();
  }, 120_000);
  it.each([["with", 0], ["without", undefined]] as const)("preserves cursors for appends but invalidates same-ID rewrites and branch switches, %s an announced revision", async (_name, revision) => {
    const f = await fixture();
    f.bodyRevision = revision;
    const latest = await f.source.handle({ op: "branch" });
    f.branch = [...f.branch, { ...f.branch[249]!, id: "entry-250" }];
    expect((await f.source.handle({ op: "branch", before: latest.previous! })).ok).toBe(true);
    f.branch = f.branch.map((entry, index) => index === 20 ? { ...entry, timestamp: "2026-02-01T00:00:00.000Z" } : entry);
    expect((await f.source.handle({ op: "branch", before: latest.previous! })).code).toBe("invalidated");
    const current = await f.source.handle({ op: "branch" });
    f.branch = f.branch.slice(0, 90);
    expect((await f.source.handle({ op: "branch", before: current.previous! })).code).toBe("invalidated");
  }, 120_000);
  it("never reads a long history whole, reads its own page once, and notices an announced edit in place", async () => {
    const f = await fixture();
    const reads = new Map<string, number>();
    const contents = new Map<string, string>();
    f.branch = Array.from({ length: 400 }, (_, i) => {
      const id = `entry-${i}`;
      contents.set(id, i % 50 === 0 ? "x".repeat(200_000) : `body-${i}`);
      // OMP keeps old contents on disk in the same way: reading the field loads it.
      return { id, parentId: i ? `entry-${i - 1}` : null, timestamp: "2026-01-01T00:00:00.000Z", type: "custom_message", customType: "fixture", details: {},
        get content() { reads.set(id, (reads.get(id) ?? 0) + 1); return contents.get(id)!; } };
    }) as unknown as SessionEntry[];
    const latest = await f.source.handle({ op: "branch" });
    expect(latest.entries).toHaveLength(100);
    expect([...reads.keys()].every(id => Number(id.slice(6)) >= 299)).toBe(true);
    expect(reads.get("entry-350")).toBe(1);
    const ref = latest.deferred!.find(body => body.bytes > 200_000)!.ref;
    expect((await f.source.handle({ op: "branch" })).generation).toBe(latest.generation!);
    expect(reads.get("entry-350")).toBe(1);
    for (let offset: number | null = 0; offset !== null;) {
      const part = await f.source.handle({ op: "body", entryId: ref, offset });
      expect(part.ok).toBe(true); offset = part.next!;
    }
    // Once more for its parts, unless the memory was needed in between.
    expect(reads.get("entry-300")! + reads.get("entry-350")!).toBeLessThan(6);
    contents.set("entry-350", "short now"); f.bodyRevision = 1;
    expect((await f.source.handle({ op: "body", entryId: ref, offset: 0 })).code).toBe("invalidated");
    expect((await f.source.handle({ op: "branch", before: latest.previous! })).code).toBe("invalidated");
    const edited = await f.source.handle({ op: "branch" });
    expect(edited.generation).not.toBe(latest.generation!);
    expect(JSON.stringify(edited.entries)).toContain("short now");
  }, 120_000);
  it("never mixes two texts in one body when OMP edits an entry without announcing it", async () => {
    const f = await fixture();
    const large = (i: number, letter: string) => ({ ...f.branch[i]!, content: letter.repeat(100_000) }) as SessionEntry & { content: string };
    const first = large(0, "a"), second = large(1, "b");
    f.branch = [first, second];
    const page = await f.source.handle({ op: "branch" });
    const [a, b] = page.deferred!.map(body => body.ref);
    expect((await f.source.handle({ op: "body", entryId: a!, offset: 0 })).ok).toBe(true);
    first.content = "c".repeat(100_000);
    // The other body takes the place of the first one in memory.
    expect((await f.source.handle({ op: "body", entryId: b!, offset: 0 })).ok).toBe(true);
    expect((await f.source.handle({ op: "body", entryId: a!, offset: 32_768 })).code).toBe("invalidated");
    // The next page announces the new text, so the reader gets out of it.
    const again = await f.source.handle({ op: "branch" });
    const body = await f.source.handle({ op: "body", entryId: again.deferred![0]!.ref, offset: 0 });
    expect(body.text).toContain("ccc");
  }, 120_000);
  it("defers large originals, bounds JSON bytes and resumes at UTF8 boundaries; rewrites invalidate refs", async () => {
    const f = await fixture();
    f.branch = [{ ...f.branch[0]!, content: "界🙂".repeat(20_000) } as SessionEntry];
    const page = await f.source.handle({ op: "branch" });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(256 * 1024);
    const ref = page.deferred![0]!.ref;
    let text = ""; let offset = 0;
    do {
      const body = await f.source.handle({ op: "body", entryId: ref, offset, limit: 32768 });
      expect(body.ok).toBe(true); expect(body.text).not.toContain("�");
      expect(Buffer.byteLength(body.text!)).toBeLessThanOrEqual(32768);
      text += body.text; if (body.next === null) break; offset = body.next!;
    } while (true);
    expect(JSON.parse(text)).toEqual(f.branch[0]);
    f.branch = [{ ...f.branch[0]!, timestamp: "changed" }];
    expect((await f.source.handle({ op: "body", entryId: ref, offset: 0 })).code).toBe("invalidated");
  }, 120_000);
  it("requires the exact original collab-prompt sender and digest, never a clipped echo", async () => {
    const f = await fixture();
    const content = "prefix".repeat(20_000) + "original tail";
    f.branch = [{ ...f.branch[0]!, type: "custom_message", customType: "collab-prompt", content, details: { from: "Device A" } } as SessionEntry];
    const operation = { op: "verify-input" as const, entryId: "entry-0", senderName: "Device A", contentDigest: await fingerprintInput([{ type: "text", text: content }]) };
    expect((await f.source.handle(operation)).matched).toBe(true);
    expect((await f.source.handle({ ...operation, senderName: "Device B" })).matched).toBe(false);
    expect((await f.source.handle({ ...operation, contentDigest: await fingerprintInput([{ type: "text", text: content.slice(0, 4096) }]) })).matched).toBe(false);
  }, 120_000);
  it("rejects removed confirmation IPC without invoking native UI", async () => {
    const f = await fixture();
    expect(await f.request({ op: "confirm-device", fingerprint: "1234 5678 9abc def0", deviceId: "browser-one", canWrite: true })).toEqual({ ok: false, code: "invalid" });
    expect((await f.request({ op: "binding" }))!.ok).toBe(true);
  }, 120_000);
  it("rejects runtime rendezvous replacement and foreign/stale native hosts", async () => {
    const f = await fixture();
    const page = await f.source.handle({ op: "branch" });
    f.room = { ...f.room!, host: { ...f.room!.host, generation: 2 } };
    expect((await f.source.handle({ op: "branch", before: page.previous! })).code).toBe("invalidated");
    await writeFile(join(f.directory, "runtime.json"), JSON.stringify({ ...f.runtime, instanceId: "replacement" }), { mode: 0o600 });
    expect((await f.source.handle({ op: "binding" })).ok).toBe(false);
  }, 120_000);
  it("persists hashed voice authorization before reply and binds it to exact native host, device and publication", async () => {
    const f = await fixture();
    const binding = { pcId: "fixture-pc", sessionId: "session-one", publicationId: "publication-one", authorityId: "authority-one", keyEpoch: "epoch-one" };
    const voiceId = randomUUID();
    const principal = "a".repeat(64);
    const deadline = new Date(Date.now() + 45_000).toISOString();
    const result = (await f.request({ op: "voice-authorize", binding, deviceId: "device-one", voiceId, principal, deadline }))!;
    expect(result.ok).toBe(true);
    const authorization = result.voiceAuthorization!;
    expect(authorization.voiceId).toBe(voiceId);
    const disk = await readFile(join(f.directory, "voice-authorizations", "extension-one.json"), "utf8");
    expect(disk).not.toContain(authorization.token);
    expect(disk).toContain(createHash("sha256").update(authorization.token).digest("hex"));
    const claim: NativeVoiceBinding = { voiceId, bindingGeneration: randomUUID(), pcId: binding.pcId, sessionId: binding.sessionId,
      roomDigest: await managedRoomGeneration(binding), ownerKey: principal, deadline: Date.parse(deadline),
      managed: { binding, deviceId: "device-one", principal, token: authorization.token, expiresAt: authorization.expiresAt } };
    expect(await f.source.verifyVoiceAuthorization(claim)).toBe(true);
    expect(f.source.isVoiceAuthorizationCurrent({ ...claim, voiceId: randomUUID() })).toBe(false);
    expect(f.source.isVoiceAuthorizationCurrent({ ...claim, bindingGeneration: randomUUID() })).toBe(false);
    expect(f.source.isVoiceAuthorizationCurrent({ ...claim, managed: { ...claim.managed!, deviceId: "device-two" } })).toBe(false);
    expect(f.source.isVoiceAuthorizationCurrent({ ...claim, managed: { ...claim.managed!, principal: "b".repeat(64) } })).toBe(false);
    expect(f.source.isVoiceAuthorizationCurrent({ ...claim, managed: { ...claim.managed!, binding: { ...binding, authorityId: "replacement" } } })).toBe(false);
    expect(f.source.isVoiceAuthorizationCurrent({ ...claim, deadline: Date.parse(deadline) + 1 })).toBe(false);
    f.room = { ...f.room!, host: { ...f.room!.host, generation: 2 } };
    expect(await f.source.verifyVoiceAuthorization(claim)).toBe(false);
    f.source.close();
    expect(f.source.isVoiceAuthorizationCurrent(claim)).toBe(false);
  }, 120_000);
  it.skipIf(process.platform !== "win32")("revalidates real Windows ACLs and listener on repeated watchdog/IPC without child probes", async () => {
    const f = await fixture();
    const exec = spyOn(childProcess, "execFile");
    const spawn = spyOn(childProcess, "spawn");
    const started = performance.now();
    try {
      for (let index = 0; index < 12; index++) {
        expect(await f.source.start(f.nativeLink)).toBe(true);
        expect((await f.request({ op: "binding" }))!.ok).toBe(true);
      }
      expect(exec).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(performance.now() - started).toBeLessThan(4000);
    } finally { exec.mockRestore(); spawn.mockRestore(); }
    // DACL drift does not update file contents/mtime: it must be detected immediately.
    const runtimeFile = join(f.directory, "runtime.json");
    await execute("icacls.exe", [runtimeFile, "/grant", "*S-1-1-0:R"]);
    expect((await f.request({ op: "binding" }))!.ok).toBe(false);
    expect(await f.source.start(f.nativeLink)).toBe(false);
  }, 30_000);
  it("keeps serving after a caller disconnects during an asynchronous native reply", async () => {
    const f = await fixture(), paused = Promise.withResolvers<void>();
    const entered = f.pauseDiscovery(paused.promise);
    const failure = Promise.withResolvers<never>();
    const caller = connect({ path: f.pointer.endpoint, signal: AbortSignal.timeout(10_000) });
    caller.on("error", failure.reject);
    caller.once("connect", () => caller.write(JSON.stringify({
      version: 1, token: f.pointer.token, requestId: "abandoned-binding", operation: { op: "binding" },
    }) + "\n"));
    try {
      await Promise.race([entered, failure.promise]);
      const closed = Promise.withResolvers<void>();
      caller.once("close", closed.resolve);
      caller.destroy();
      await closed.promise;
      paused.resolve();
      const subsequent = await f.request({ op: "binding" });
      expect(subsequent).toMatchObject({ ok: true, binding: { sessionId: "session-one", instanceId: "extension-one" } });
      expect((await f.request({ op: "branch", limit: 100 }))!.ok).toBe(true);
    } finally { caller.destroy(); paused.resolve(); }
  }, 30_000);
  it("does not adopt a different native link's in-flight successful start", async () => {
    const f = await fixture(), paused = Promise.withResolvers<void>();
    try {
      const entered = f.pauseDiscovery(paused.promise);
      const original = f.source.start(f.nativeLink);
      await entered;
      const successor = f.source.start(f.nativeLink.replace("fixture-room", "successor-room"));
      paused.resolve();
      expect(await successor).toBe(false);
      expect(await original).toBe(true);
      expect((await f.request({ op: "binding" }))!.ok).toBe(true);
    } finally { paused.resolve(); }
  }, 30_000);
});
