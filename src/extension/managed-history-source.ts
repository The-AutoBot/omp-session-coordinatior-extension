import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { chmod, lstat, mkdir, open, readFile, realpath, readdir, readlink, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionContext, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import type { ManagedSourceBinding, ManagedSourceOperation, ManagedSourcePointer, ManagedSourceReply, ManagedDeferredBody } from "../shared/managed-history";
import { managedBindingSchema, sameManagedBinding, type ManagedBinding } from "../shared/managed-history";
import type { NativeVoiceBinding } from "../shared/protocol";
import { discoverLocalCollabRoom, type RegistryRoom } from "./collab-registry";
import { fingerprintInputSegments, type InputReceiptContent } from "../shared/collab-input-receipts";

import { assertWindowsPrivatePath, establishWindowsPrivatePath, assertWindowsListener } from "./managed-windows-security";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const MAX_REPLY = 192 * 1024;
const MAX_REQUEST = 4096;
/** A longer entry is only announced in its page. The reader fetches it in parts. */
const DEFERRED_BYTES = 12 * 1024;
interface RuntimePointer { version: 1; pcId: string; pid: number; instanceId: string; relayOrigin: string }
interface SourceContext { pcId: string; sessionId: string; instanceId: string; generation: number; ctx: ExtensionContext }
interface VoiceAuthorization {
  voiceId: string; principal: string; deviceId: string; binding: ManagedBinding; expiresAt: string;
  tokenHash: string; source: ManagedSourceBinding; context: SourceContext; runtimeInstanceId: string;
  bindingGeneration?: string;
}
export interface ManagedHistorySourceOptions {
  binding(): SourceContext | null;
  root?: string;
  discover?(sessionId: string, pid: number): Promise<RegistryRoom | null>;
}
export function managedHistoryRoot(): string {
  return process.env.OMP_MANAGED_HISTORY_ROOT ?? join(process.platform === "win32"
    ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
    : process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "omp-session-coordinator", "pc-runtime");
}
/** Recognize local capabilities before the public/manual publication parser. Never rewrite them. */
export function managedNativeRelay(link: string): string | null {
  try {
    const outer = new URL(link);
    const relay = new URL(decodeURIComponent(outer.hash.slice(1)));
    const room = /^\/r\/[A-Za-z0-9_-]{10,64}(?:\.([A-Za-z0-9_-]+))?$/.exec(relay.pathname);
    const secret = room?.[1] ?? relay.hash.slice(1);
    if (link.length > 4096 || !["http:", "https:"].includes(outer.protocol) || outer.username || outer.password || outer.search ||
        relay.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(relay.hostname) ||
        relay.username || relay.password || relay.search || !room || (room[1] !== undefined && relay.hash) ||
        !/^(?:[A-Za-z0-9_-]{43}|[A-Za-z0-9_-]{64})$/.test(secret) ||
        Buffer.from(secret, "base64url").toString("base64url") !== secret) return null;
    return relay.origin;
  } catch { return null; }
}

async function privatePath(path: string, directory: boolean): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) throw new Error("unsafe-path");
  if (process.platform !== "win32") {
    if (info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error("unsafe-owner");
  } else {
    assertWindowsPrivatePath(path, directory);
  }
}
async function protect(path: string): Promise<void> {
  if (process.platform !== "win32") return;
  establishWindowsPrivatePath(path, true);
}
async function listenerOwned(runtime: RuntimePointer, expectedCreation?: string): Promise<string | undefined> {
  process.kill(runtime.pid, 0);
  const url = new URL(runtime.relayOrigin);
  if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/" || url.search || url.hash || url.username || url.password) throw new Error("invalid-listener");
  if (process.platform === "win32") {
    return assertWindowsListener(runtime.pid, Number(url.port), expectedCreation);
  } else {
    const processInfo = await lstat(`/proc/${runtime.pid}`);
    if (processInfo.uid !== process.getuid?.()) throw new Error("foreign-runtime");
    const sockets = new Set<string>();
    for (const fd of await readdir(`/proc/${runtime.pid}/fd`)) {
      try { sockets.add(await readlink(`/proc/${runtime.pid}/fd/${fd}`)); } catch { /* Descriptor closed concurrently. */ }
    }
    const port = Number(url.port).toString(16).toUpperCase().padStart(4, "0");
    const tcp = await readFile(`/proc/${runtime.pid}/net/tcp`, "utf8");
    if (!tcp.split("\n").some(line => { const fields = line.trim().split(/\s+/); return fields[1] === `0100007F:${port}` && fields[3] === "0A" && sockets.has(`socket:[${fields[9]}]`); })) throw new Error("foreign-listener");
  }
}

/** Private IPC only: canonical entries never enter the coordinator's legacy room publication. */
export class ManagedHistorySource {
  private server: Server | undefined;
  private pointer: ManagedSourcePointer | undefined;
  private runtime: RuntimePointer | undefined;
  private runtimeCreation: string | undefined;
  private starting: Promise<boolean> | undefined;
  private removing = Promise.resolve();
  private ownedSocketDirectory: string | undefined;
  private epoch = 0;
  private readonly sockets = new Set<Socket>();
  private readonly cursors = new Map<string, { generation: string; end: number }>();
  private readonly refs = new Map<string, { generation: string; id: string; digest: string }>();
  /** The branch of the current generation. Its contents may be 100 MB, so nothing below reads them all. */
  private branch: readonly SessionEntry[] = [];
  private revision: number | undefined;
  /** Only for an OMP without `bodyRevision`. */
  private hashes: string[] = [];
  private measured = new WeakMap<SessionEntry, { size: number; digest: string }>();
  /** A long entry is read in many parts. The memory is given back when it is needed. */
  private lastBody: { digest: string; bytes: WeakRef<Buffer> } | undefined;
  private contentGeneration = randomUUID();
  private hostKey = "";
  private readonly voiceAuthorizations = new Map<string, VoiceAuthorization>();
  private voiceAuthorizing = false;
  constructor(private readonly options: ManagedHistorySourceOptions) {}

  async start(nativeLink: string): Promise<boolean> {
    if (!managedNativeRelay(nativeLink)) { this.close(); return false; }
    // A successor must never inherit an earlier link/binding's successful start.
    // The existing watchdog retries after this single flight has settled.
    if (this.starting) return false;
    const epoch = this.epoch;
    const task = this.open(nativeLink, epoch);
    this.starting = task;
    try { return await task; } finally { if (this.starting === task) this.starting = undefined; }
  }
  private async open(nativeLink: string, epoch: number): Promise<boolean> {
    const captured = this.options.binding();
    if (!captured) return false;
    try {
      const root = resolve(this.options.root ?? managedHistoryRoot());
      await privatePath(root, true);
      const directory = join(root, "managed-history");
      await privatePath(directory, true);
      const runtimeFile = join(directory, "runtime.json");
      await privatePath(runtimeFile, false);
      if ((await lstat(runtimeFile)).size > MAX_REQUEST) return false;
      const runtime = JSON.parse(await readFile(runtimeFile, "utf8")) as RuntimePointer;
      if (runtime.version !== 1 || runtime.pcId !== captured.pcId || !Number.isSafeInteger(runtime.pid) || runtime.pid <= 0 ||
          typeof runtime.instanceId !== "string" || !/^[\w-]{1,128}$/.test(runtime.instanceId) || runtime.relayOrigin !== managedNativeRelay(nativeLink)) return false;
      const creation = await listenerOwned(runtime, this.runtime?.instanceId === runtime.instanceId ? this.runtimeCreation : undefined);
      const room = await (this.options.discover ?? discoverLocalCollabRoom)(captured.sessionId, process.pid);
      if (!room || room.url !== nativeLink || room.host.sessionId !== captured.sessionId || !room.host.connected || room.host.access !== "control" || this.options.binding() !== captured || epoch !== this.epoch) return false;
      if (this.server && JSON.stringify(this.runtime) === JSON.stringify(runtime)) {
        if (process.platform === "win32") await this.assertPublishedPointer(directory);
        return true;
      }
      this.close();
      const ownEpoch = this.epoch;
      await this.removing;
      const sources = join(directory, "sources");
      const created = await mkdir(sources, { recursive: true, mode: 0o700 });
      if (created) await protect(sources);
      await privatePath(sources, true);
      if (await realpath(sources) !== resolve(sources)) throw new Error("unsafe-path");
      if (!/^[\w-]{1,128}$/.test(captured.instanceId)) return false;
      const token = randomBytes(32).toString("base64url");
      const suffix = digest(`${captured.instanceId}:${token}`);
      let socketDirectory = sources;
      if (process.platform !== "win32") {
        const uid = process.getuid?.();
        if (uid === undefined) throw new Error("private-socket-owner-unavailable");
        let runtimeDirectory: string | undefined;
        if (process.env.XDG_RUNTIME_DIR) {
          try {
            await privatePath(process.env.XDG_RUNTIME_DIR, true);
            if (await realpath(process.env.XDG_RUNTIME_DIR) === resolve(process.env.XDG_RUNTIME_DIR)) runtimeDirectory = process.env.XDG_RUNTIME_DIR;
          } catch { /* Only an independently safe directory is eligible. */ }
        }
        const candidate = runtimeDirectory ? join(runtimeDirectory, "omp-managed-history") : null;
        socketDirectory = candidate && Buffer.byteLength(join(candidate, `${suffix.slice(0, 32)}.sock`)) < 104 ? candidate : `/tmp/omp-managed-${uid}`;
        try { await mkdir(socketDirectory, { mode: 0o700 }); this.ownedSocketDirectory = socketDirectory; }
        catch (error) { if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error; }
        await privatePath(socketDirectory, true);
        if (await realpath(socketDirectory) !== resolve(socketDirectory)) throw new Error("unsafe-socket-parent");
      }
      const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\omp-managed-history-${suffix}` : join(socketDirectory, `${suffix.slice(0, 32)}.sock`);
      if (process.platform !== "win32" && Buffer.byteLength(endpoint) >= 104) throw new Error("private-socket-path-too-long");
      const server = createServer({ allowHalfOpen: true }, socket => this.accept(socket));
      this.server = server;
      server.on("error", () => this.close());
      const listening = Promise.withResolvers<void>();
      server.once("error", listening.reject);
      server.listen(endpoint, () => { server.off("error", listening.reject); listening.resolve(); });
      await listening.promise;
      if (process.platform !== "win32") await chmod(endpoint, 0o600);
      if (ownEpoch !== this.epoch || this.options.binding() !== captured) { server.close(); return false; }
      const pointer: ManagedSourcePointer = { version: 1, pcId: captured.pcId, sessionId: captured.sessionId, instanceId: captured.instanceId, pid: process.pid, endpoint, token };
      const path = join(sources, `${pointer.instanceId}.json`);
      const temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(pointer), { mode: 0o600, flag: "wx" });
      if (process.platform === "win32") {
        // File inherits the verified owner-only directory DACL.
        await privatePath(temporary, false);
      }
      if (ownEpoch !== this.epoch) { await unlink(temporary); return false; }
      await rename(temporary, path);
      this.pointer = pointer;
      this.runtime = runtime;
      this.runtimeCreation = creation;
      return true;
    } catch { this.close(); return false; }
  }
  close(): void {
    this.epoch++;
    this.voiceAuthorizations.clear();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    const server = this.server; this.server = undefined;
    const directory = this.ownedSocketDirectory; this.ownedSocketDirectory = undefined;
    if (server || directory) {
      const closed = Promise.withResolvers<void>();
      if (server) server.close(() => closed.resolve());
      else closed.resolve();
      this.removing = this.removing.then(() => closed.promise).then(async () => {
        if (directory) {
          try { await privatePath(directory, true); await rmdir(directory); }
          catch { /* Shared directory still in use or ownership no longer proven: leave it untouched. */ }
        }
      });
    }
    const pointer = this.pointer; this.pointer = undefined; this.runtime = undefined;
    this.runtimeCreation = undefined;
    this.resetContent();
    if (pointer) {
      const path = join(resolve(this.options.root ?? managedHistoryRoot()), "managed-history", "sources", `${pointer.instanceId}.json`);
      this.removing = this.removing.then(async () => { try { const current = JSON.parse(await readFile(path, "utf8")); if (current.token === pointer.token) await unlink(path); } catch { /* Already removed; never remove a foreign pointer. */ } });
    }
  }
  private accept(socket: Socket): void {
    // Transport failures belong to this caller, not the native OMP process.
    // A peer may close after the writable-state check and fail end() asynchronously.
    socket.on("error", () => socket.destroy());
    if (this.sockets.size >= 8) { socket.destroy(); return; }
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.setTimeout(120_000, () => socket.destroy());
    let data = Buffer.alloc(0); let dispatched = false;
    socket.on("data", chunk => {
      if (dispatched || data.length + chunk.length > MAX_REQUEST) { socket.destroy(); return; }
      data = Buffer.concat([data, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      const newline = data.indexOf(10);
      if (newline < 0) return;
      dispatched = true;
      if (newline !== data.length - 1) { socket.destroy(); return; }
      void (async () => {
        try {
          const request = JSON.parse(data.subarray(0, newline).toString("utf8"));
          const token = this.pointer?.token;
          if (!token || request.version !== 1 || typeof request.token !== "string" || request.token.length !== token.length ||
              !timingSafeEqual(Buffer.from(request.token), Buffer.from(token)) || typeof request.requestId !== "string" || !/^[\w-]{1,128}$/.test(request.requestId)) { socket.destroy(); return; }
          const result = await this.handle(request.operation);
          if (!socket.destroyed && socket.writable && !socket.writableEnded) {
            socket.end(JSON.stringify({ version: 1, requestId: request.requestId, result }) + "\n");
          }
        } catch { socket.destroy(); }
      })();
    });
  }
  private async assertPublishedPointer(directory: string): Promise<void> {
    await privatePath(join(directory, "sources"), true);
    if (!this.pointer) throw Error("source-pointer-unavailable");
    const path = join(directory, "sources", `${this.pointer.instanceId}.json`);
    await privatePath(path, false);
    if (JSON.stringify(JSON.parse(await readFile(path, "utf8"))) !== JSON.stringify(this.pointer)) throw Error("source-pointer-replaced");
  }
  private async binding(): Promise<ManagedSourceBinding | null> {
    const captured = this.options.binding(); const runtime = this.runtime; const epoch = this.epoch;
    if (!captured || !runtime || captured.ctx.sessionManager.getSessionId() !== captured.sessionId) return null;
    const root = resolve(this.options.root ?? managedHistoryRoot());
    const directory = join(root, "managed-history");
    const path = join(directory, "runtime.json");
    if (process.platform === "win32") {
      await privatePath(root, true);
      await privatePath(directory, true);
      await this.assertPublishedPointer(directory);
    }
    await privatePath(path, false);
    const current = JSON.parse(await readFile(path, "utf8")) as RuntimePointer;
    if (JSON.stringify(current) !== JSON.stringify(runtime)) return null;
    await listenerOwned(runtime, this.runtimeCreation);
    const room = await (this.options.discover ?? discoverLocalCollabRoom)(captured.sessionId, process.pid);
    if (epoch !== this.epoch || this.options.binding() !== captured || !room?.url || room.host.sessionId !== captured.sessionId ||
        managedNativeRelay(room.url) !== runtime.relayOrigin || !room.host.connected || room.host.access !== "control") return null;
    return { pcId: captured.pcId, sessionId: captured.sessionId, instanceId: captured.instanceId, generation: captured.generation, nativeLink: room.url, hostInstanceId: room.host.instanceId, hostGeneration: room.host.generation };
  }
  private resetContent(): void {
    this.contentGeneration = randomUUID(); this.branch = []; this.hashes = []; this.measured = new WeakMap(); this.lastBody = undefined;
    this.cursors.clear(); this.refs.clear(); this.hostKey = "";
  }
  private canonical(binding: ManagedSourceBinding): { entries: SessionEntry[]; generation: string } {
    const manager: { getBranch(): SessionEntry[]; bodyRevision?: number } = this.options.binding()!.ctx.sessionManager;
    const entries = manager.getBranch(), revision = manager.bodyRevision, hostKey = JSON.stringify(binding);
    // OMP appends entries, replaces them, or edits them in place and then raises bodyRevision.
    const hashes = revision === undefined ? entries.map(entry => digest(JSON.stringify(entry))) : [];
    const kept = revision === undefined ? this.hashes.every((hash, index) => hashes[index] === hash)
      : revision === this.revision && this.branch.every((entry, index) => entries[index] === entry);
    if (hostKey !== this.hostKey || !kept) this.resetContent();
    this.hostKey = hostKey; this.branch = entries; this.revision = revision; this.hashes = hashes;
    return { entries, generation: this.contentGeneration };
  }
  private measure(entry: SessionEntry): { size: number; digest: string } {
    let result = this.measured.get(entry);
    if (!result) {
      const text = JSON.stringify(entry), size = Buffer.byteLength(text);
      result = { size, digest: size > DEFERRED_BYTES ? digest(text) : "" };
      this.measured.set(entry, result);
    }
    return result;
  }
  /** All parts of a body come from the text its page announced. Without this check a rare edit that OMP does not announce, after a failed write, could mix two. */
  private bodyBytes(entry: SessionEntry, expected: string): Buffer | undefined {
    const kept = this.lastBody?.digest === expected ? this.lastBody.bytes.deref() : undefined;
    if (kept) return kept;
    const text = JSON.stringify(entry);
    if (digest(text) !== expected) return undefined;
    const bytes = Buffer.from(text);
    this.lastBody = { digest: expected, bytes: new WeakRef(bytes) };
    return bytes;
  }
  isVoiceAuthorizationCurrent(claim: NativeVoiceBinding): boolean {
    const managed = claim.managed;
    if (!managed || !/^[A-Za-z0-9_-]{43}$/.test(managed.token)) return false;
    const grant = this.voiceAuthorizations.get(digest(managed.token));
    const context = this.options.binding();
    return grant !== undefined && this.server !== undefined && this.runtime?.instanceId === grant.runtimeInstanceId &&
      context === grant.context && context?.ctx.mode === "tui" && context.ctx.hasUI &&
      context.ctx.sessionManager.getSessionId() === grant.source.sessionId &&
      claim.pcId === grant.source.pcId && claim.sessionId === grant.source.sessionId &&
      grant.voiceId === claim.voiceId && grant.principal === managed.principal && grant.deviceId === managed.deviceId &&
      sameManagedBinding(grant.binding, managed.binding) && grant.expiresAt === managed.expiresAt &&
      claim.deadline <= Date.parse(grant.expiresAt) && claim.deadline > Date.now() && Date.parse(grant.expiresAt) > Date.now() &&
      (grant.bindingGeneration === undefined || grant.bindingGeneration === claim.bindingGeneration);
  }
  async verifyVoiceAuthorization(claim: NativeVoiceBinding): Promise<boolean> {
    if (!this.isVoiceAuthorizationCurrent(claim)) return false;
    try {
      const grant = this.voiceAuthorizations.get(digest(claim.managed!.token))!;
      const source = await this.binding();
      if (!this.isVoiceAuthorizationCurrent(claim) || JSON.stringify(source) !== JSON.stringify(grant.source)) return false;
      grant.bindingGeneration = claim.bindingGeneration;
      return true;
    } catch { return false; }
  }
  private async authorizeVoice(operation: Extract<ManagedSourceOperation, { op: "voice-authorize" }>, source: ManagedSourceBinding, context: SourceContext): Promise<ManagedSourceReply> {
    if (this.voiceAuthorizing || !this.runtime || context.ctx.mode !== "tui" || !context.ctx.hasUI ||
        !managedBindingSchema.safeParse(operation.binding).success ||
        operation.binding.pcId !== source.pcId || operation.binding.sessionId !== source.sessionId ||
        !/^[0-9a-f-]{36}$/i.test(operation.voiceId) || !/^[A-Za-z0-9_-]{1,128}$/.test(operation.deviceId) ||
        typeof operation.principal !== "string" || !operation.principal.length || operation.principal.length > 256 || /[\x00-\x1f\x7f]/.test(operation.principal) ||
        !Number.isFinite(Date.parse(operation.deadline)) || Date.parse(operation.deadline) <= Date.now() || Date.parse(operation.deadline) > Date.now() + 45_000) return { ok: false, code: "denied" };
    this.voiceAuthorizing = true;
    const token = randomBytes(32).toString("base64url");
    const tokenHash = digest(token);
    try {
      for (const [key, grant] of this.voiceAuthorizations) if (Date.parse(grant.expiresAt) <= Date.now()) this.voiceAuthorizations.delete(key);
      if (this.voiceAuthorizations.size >= 64) return { ok: false, code: "capacity" };
      const grant: VoiceAuthorization = { voiceId: operation.voiceId, principal: operation.principal, deviceId: operation.deviceId,
        binding: operation.binding, expiresAt: operation.deadline, tokenHash, source, context, runtimeInstanceId: this.runtime.instanceId };
      const directory = join(resolve(this.options.root ?? managedHistoryRoot()), "managed-history", "voice-authorizations");
      const created = await mkdir(directory, { recursive: true, mode: 0o700 });
      if (created) await protect(directory);
      await privatePath(directory, true);
      const path = join(directory, `${source.instanceId}.json`);
      const temporary = `${path}.${randomUUID()}.tmp`;
      this.voiceAuthorizations.set(tokenHash, grant);
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ version: 1, instanceId: source.instanceId, grants: Array.from(this.voiceAuthorizations.values(), ({ context: _context, ...record }) => record) }));
        await file.sync();
      } finally { await file.close(); }
      await privatePath(temporary, false);
      await rename(temporary, path);
      if (process.platform !== "win32") {
        const parent = await open(directory, "r");
        try { await parent.sync(); } finally { await parent.close(); }
      }
      const current = await this.binding();
      if (context !== this.options.binding() || JSON.stringify(current) !== JSON.stringify(source)) {
        this.voiceAuthorizations.delete(tokenHash);
        return { ok: false, code: "replaced" };
      }
      return { ok: true, binding: source, voiceAuthorization: { voiceId: grant.voiceId, principal: grant.principal, token, expiresAt: grant.expiresAt } };
    } catch {
      this.voiceAuthorizations.delete(tokenHash);
      return { ok: false, code: "unavailable" };
    } finally { this.voiceAuthorizing = false; }
  }
  async handle(operation: ManagedSourceOperation): Promise<ManagedSourceReply> {
    try {
      const binding = await this.binding();
      if (!binding) return { ok: false, code: "unavailable" };
      const context = this.options.binding()!;
      if (operation.op === "binding") return { ok: true, binding };
      if (operation.op === "voice-authorize") return await this.authorizeVoice(operation, binding, context);
      const canonical = this.canonical(binding);
      if (operation.op === "verify-input") {
        const entry = context.ctx.sessionManager.getEntry(operation.entryId);
        if (!entry || !canonical.entries.some(item => item.id === entry.id)) return { ok: false, code: "unavailable" };
        const originalDigest = digest(JSON.stringify(entry));
        let matched = false;
        if (entry.type === "custom_message" && entry.customType === "collab-prompt" && typeof entry.details === "object" && entry.details !== null && "from" in entry.details && entry.details.from === operation.senderName) {
          const content = typeof entry.content === "string" ? [{ type: "text" as const, text: entry.content }] : entry.content;
          const hash = createHash("sha256"); for (const segment of fingerprintInputSegments(content as InputReceiptContent[])) hash.update(segment);
          matched = hash.digest("hex") === operation.contentDigest;
        }
        const after = await this.binding();
        if (JSON.stringify(after) !== JSON.stringify(binding) || this.options.binding() !== context) return { ok: false, code: "replaced" };
        const currentEntry = context.ctx.sessionManager.getEntry(operation.entryId);
        const current = this.canonical(binding);
        if (!currentEntry || digest(JSON.stringify(currentEntry)) !== originalDigest || current.generation !== canonical.generation) return { ok: false, code: "invalidated" };
        return { ok: true, binding, matched };
      }
      if (operation.op === "body") {
        if (!Number.isSafeInteger(operation.offset) || operation.offset < 0) return { ok: false, code: "invalid" };
        const ref = this.refs.get(operation.entryId);
        if (!ref || ref.generation !== canonical.generation) return { ok: false, code: "invalidated" };
        const entry = context.ctx.sessionManager.getEntry(ref.id);
        if (!entry || !canonical.entries.some(item => item.id === ref.id)) return { ok: false, code: "invalidated" };
        const bytes = this.bodyBytes(entry, ref.digest);
        if (!bytes) { this.resetContent(); return { ok: false, code: "invalidated" }; }
        const offset = operation.offset;
        const limit = Math.min(32 * 1024, Math.max(4, operation.limit ?? 32 * 1024));
        if (!Number.isSafeInteger(limit) || offset > bytes.length || offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) return { ok: false, code: "invalid" };
        let end = Math.min(bytes.length, offset + limit);
        while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
        return { ok: true, binding, generation: canonical.generation, entryId: operation.entryId, text: bytes.subarray(offset, end).toString("utf8"), next: end < bytes.length ? end : null };
      }
      if (operation.op !== "branch") return { ok: false, code: "invalid" };
      const count = Math.min(100, operation.limit ?? 100);
      if (!Number.isSafeInteger(count) || count < 1) return { ok: false, code: "invalid" };
      let end = canonical.entries.length;
      if (operation.before !== undefined) {
        const cursor = this.cursors.get(operation.before);
        if (!cursor || cursor.generation !== canonical.generation) return { ok: false, code: "invalidated" };
        end = cursor.end;
      }
      const entries: unknown[] = []; const deferred: ManagedDeferredBody[] = []; let bytes = 0; let start = end;
      while (start > 0 && entries.length < count) {
        const entry = canonical.entries[start - 1]!;
        const { size, digest: contentDigest } = this.measure(entry);
        let projected: unknown = entry;
        let body: ManagedDeferredBody | undefined;
        let cost = size + 4;
        if (size > DEFERRED_BYTES) {
          const ref = digest(`${canonical.generation}:${entry.id}:${contentDigest}`);
          projected = { id: entry.id, type: entry.type, timestamp: entry.timestamp };
          body = { entryId: entry.id, ref, bytes: size, reason: "deferred" };
          cost = Buffer.byteLength(JSON.stringify(projected)) + Buffer.byteLength(JSON.stringify(body)) + 4;
        }
        if (bytes + cost > MAX_REPLY) break;
        if (body) {
          this.refs.set(body.ref, { generation: canonical.generation, id: entry.id, digest: contentDigest });
          deferred.unshift(body);
        }
        bytes += cost; entries.unshift(projected); start--;
      }
      let previous: string | null = null;
      if (start > 0) { previous = digest(`managed-source-cursor:v1:${canonical.generation}:${start}`); this.cursors.set(previous, { generation: canonical.generation, end: start }); }
      // Bound private lookup state without publishing a catalogue.
      while (this.cursors.size > 2048) this.cursors.delete(this.cursors.keys().next().value!);
      while (this.refs.size > 4096) this.refs.delete(this.refs.keys().next().value!);
      return { ok: true, binding, generation: canonical.generation, entries, previous, deferred };
    } catch { return { ok: false, code: "unavailable" }; }
  }
}
