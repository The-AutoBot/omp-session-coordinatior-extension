import { dlopen, FFIType, ptr, read, type Pointer } from 'bun:ffi';
import { dirname, isAbsolute, resolve } from 'node:path';

// Mirrored in the standalone extension. No subprocesses, TTL or metadata-only ACL cache.
function loadNative() {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) throw Error('managed-windows-platform');
  const kernel = dlopen('kernel32.dll', {
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: FFIType.ptr },
    GetFileInformationByHandle: { args: ['ptr', 'ptr'], returns: FFIType.bool },
    OpenProcess: { args: ['u32', 'bool', 'u32'], returns: FFIType.ptr },
    GetProcessTimes: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: FFIType.bool },
    WaitForSingleObject: { args: ['ptr', 'u32'], returns: FFIType.u32 },
    CloseHandle: { args: ['ptr'], returns: FFIType.bool },
    LocalFree: { args: ['ptr'], returns: FFIType.ptr },
  });
  const security = dlopen('advapi32.dll', {
    OpenProcessToken: { args: ['ptr', 'u32', 'ptr'], returns: FFIType.bool },
    GetTokenInformation: { args: ['ptr', 'i32', 'ptr', 'u32', 'ptr'], returns: FFIType.bool },
    GetSecurityInfo: { args: ['ptr', 'i32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: FFIType.u32 },
    GetAce: { args: ['ptr', 'u32', 'ptr'], returns: FFIType.bool },
    GetSecurityDescriptorDacl: { args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: FFIType.bool },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: FFIType.bool },
    SetSecurityInfo: { args: ['ptr', 'i32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr'], returns: FFIType.u32 },
  });
  const network = dlopen('iphlpapi.dll', {
    GetExtendedTcpTable: { args: ['ptr', 'ptr', 'bool', 'u32', 'i32', 'u32'], returns: FFIType.u32 },
  });
  return { kernel: kernel.symbols, security: security.symbols, network: network.symbols };
}
const native = process.platform === 'win32' ? loadNative() : undefined;
function api() {
  if (!native) throw Error('managed-windows-platform');
  return native;
}
const wide = (text: string) => Buffer.from(`${text}\0`, 'utf16le');
const pointer = () => Buffer.alloc(8);
const address = (buffer: Buffer): Pointer | null => Number(buffer.readBigUInt64LE()) as Pointer || null;
function sid(pointer: Pointer): string {
  if (read.u8(pointer, 0) !== 1) throw Error('managed-windows-sid');
  const count = read.u8(pointer, 1);
  if (count > 15) throw Error('managed-windows-sid');
  let authority = 0;
  for (let index = 0; index < 6; index++) authority = authority * 256 + read.u8(pointer, 2 + index);
  let result = `S-1-${authority}`;
  for (let index = 0; index < count; index++) result += `-${read.u32(pointer, 8 + index * 4)}`;
  return result;
}
function processOwner(handle: Pointer): string {
  const { kernel, security } = api();
  const output = pointer();
  if (!security.OpenProcessToken(handle, 8, ptr(output))) throw Error('managed-windows-token');
  const token = address(output)!;
  try {
    const required = Buffer.alloc(4);
    security.GetTokenInformation(token, 1, null, 0, ptr(required));
    const length = required.readUInt32LE();
    if (length < 16 || length > 65536) throw Error('managed-windows-token');
    const data = Buffer.alloc(length);
    if (!security.GetTokenInformation(token, 1, ptr(data), length, ptr(required))) throw Error('managed-windows-token');
    const offset = Number(data.readBigUInt64LE() - BigInt(ptr(data)));
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + 8 > length || offset + 8 + data[offset + 1]! * 4 > length) throw Error('managed-windows-token');
    return sid((ptr(data) + offset) as Pointer);
  } finally { kernel.CloseHandle(token); }
}
function currentOwner(): string {
  const { kernel } = api();
  const handle = Number(kernel.OpenProcess(0x1000, false, process.pid)) as Pointer;
  if (!handle) throw Error('managed-windows-process');
  try { return processOwner(handle); } finally { kernel.CloseHandle(handle); }
}
function openPath(path: string, writeDacl = false): Pointer {
  if (!isAbsolute(path) || path.includes('\0')) throw Error('managed-windows-path');
  const { kernel } = api();
  const name = wide(resolve(path));
  const handle = Number(kernel.CreateFileW(ptr(name), 0x20080 | (writeDacl ? 0x40000 : 0), 7, null, 3, 0x02200000, null)) as Pointer;
  if (!handle || !Number.isSafeInteger(handle) || handle < 0) throw Error('managed-windows-path');
  return handle;
}
function fileInfo(handle: Pointer): Buffer {
  const data = Buffer.alloc(52);
  if (!api().kernel.GetFileInformationByHandle(handle, ptr(data)) || data.readUInt32LE() & 0x400) throw Error('managed-windows-reparse');
  return data;
}
function rejectLinkedAncestors(path: string): void {
  const { kernel } = api();
  let parent = dirname(resolve(path));
  for (;;) {
    const handle = openPath(parent);
    try { if (!(fileInfo(handle).readUInt32LE() & 0x10)) throw Error('managed-windows-directory'); }
    finally { kernel.CloseHandle(handle); }
    const next = dirname(parent);
    if (next === parent) return;
    parent = next;
  }
}
function inspect(handle: Pointer, directory: boolean, owner: string): void {
  const { kernel, security } = api();
  const info = fileInfo(handle);
  if (Boolean(info.readUInt32LE() & 0x10) !== directory || !directory && info.readUInt32LE(40) !== 1) throw Error('managed-windows-path-kind');
  const ownerOutput = pointer(), daclOutput = pointer(), descriptorOutput = pointer();
  if (security.GetSecurityInfo(handle, 1, 5, ptr(ownerOutput), null, ptr(daclOutput), null, ptr(descriptorOutput))) throw Error('managed-windows-security');
  try {
    const actualOwner = address(ownerOutput), dacl = address(daclOutput);
    if (!actualOwner || sid(actualOwner) !== owner) throw Error('managed-windows-owner');
    if (!dacl) throw Error('managed-windows-dacl');
    const count = read.u16(dacl, 4), aclSize = read.u16(dacl, 2), aceOutput = pointer();
    let fullControl = false;
    for (let index = 0; index < count; index++) {
      if (!security.GetAce(dacl, index, ptr(aceOutput))) throw Error('managed-windows-dacl');
      const ace = address(aceOutput)!;
      const size = read.u16(ace, 2);
      if (ace < dacl + 8 || size < 16 || ace + size > dacl + aclSize || read.u8(ace, 0) !== 0) throw Error('managed-windows-dacl');
      if (8 + 8 + read.u8(ace, 9) * 4 > size) throw Error('managed-windows-dacl');
      const principal = sid((ace + 8) as Pointer);
      if (principal !== owner && principal !== 'S-1-5-18') throw Error('managed-windows-dacl');
      if (principal === owner && !(read.u8(ace, 1) & 8) && (read.u32(ace, 4) & 0x1f01ff) === 0x1f01ff) fullControl = true;
    }
    if (!fullControl) throw Error('managed-windows-dacl');
  } finally { kernel.LocalFree(address(descriptorOutput)); }
}

/** Current user owns the object; only that user and SYSTEM may have allow ACEs. Re-read DACL every call. */
export function assertWindowsPrivatePath(path: string, directory: boolean): void {
  rejectLinkedAncestors(path);
  const handle = openPath(path);
  try { inspect(handle, directory, currentOwner()); } finally { api().kernel.CloseHandle(handle); }
}

/** Feature-owned paths only. Writes the protected DACL, never owner/group/SACL or privilege state. */
export function establishWindowsPrivatePath(path: string, directory: boolean): void {
  rejectLinkedAncestors(path);
  const { kernel, security } = api(), owner = currentOwner(), handle = openPath(path, true);
  const descriptorOutput = pointer();
  try {
    fileInfo(handle);
    const ownerOutput = pointer(), existing = pointer();
    if (security.GetSecurityInfo(handle, 1, 1, ptr(ownerOutput), null, null, null, ptr(existing))) throw Error('managed-windows-security');
    try { if (!address(ownerOutput) || sid(address(ownerOutput)!) !== owner) throw Error('managed-windows-owner'); }
    finally { kernel.LocalFree(address(existing)); }
    const inheritance = directory ? 'OICI' : '';
    const sddl = wide(`D:P(A;${inheritance};FA;;;${owner})(A;${inheritance};FA;;;SY)`);
    if (!security.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(sddl), 1, ptr(descriptorOutput), null)) throw Error('managed-windows-security');
    const daclOutput = pointer(), present = Buffer.alloc(4), defaulted = Buffer.alloc(4);
    if (!security.GetSecurityDescriptorDacl(address(descriptorOutput), ptr(present), ptr(daclOutput), ptr(defaulted)) || !present.readUInt32LE() || !address(daclOutput)) throw Error('managed-windows-security');
    if (security.SetSecurityInfo(handle, 1, 0x80000004, null, null, address(daclOutput), null)) throw Error('managed-windows-security');
    inspect(handle, directory, owner);
  } finally { if (address(descriptorOutput)) kernel.LocalFree(address(descriptorOutput)); kernel.CloseHandle(handle); }
}

/** Exact creation FILETIME, not a PID/mtime cache. Every call reopens and checks the live primary token. */
export function windowsOwnedProcess(pid: number, expectedCreation?: string): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('managed-windows-process');
  const { kernel } = api(), handle = Number(kernel.OpenProcess(0x101000, false, pid)) as Pointer;
  if (!handle) throw Error('managed-windows-process');
  try {
    const times = Buffer.alloc(32);
    if (kernel.WaitForSingleObject(handle, 0) !== 258 || !kernel.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24)) || processOwner(handle) !== currentOwner()) throw Error('managed-windows-process');
    const creation = times.readBigUInt64LE().toString();
    if (expectedCreation !== undefined && expectedCreation !== creation) throw Error('managed-windows-process-replaced');
    return creation;
  } finally { kernel.CloseHandle(handle); }
}

/** IPv4 loopback listener must still belong to the exact qualified process lifetime. */
export function assertWindowsListener(pid: number, port: number, expectedCreation?: string): string {
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) throw Error('managed-windows-listener');
  const creation = windowsOwnedProcess(pid, expectedCreation), { network } = api();
  const size = Buffer.alloc(4);
  if (network.GetExtendedTcpTable(null, ptr(size), false, 2, 3, 0) !== 122) throw Error('managed-windows-listener');
  const length = size.readUInt32LE();
  if (length < 4 || length > 16 * 1024 * 1024) throw Error('managed-windows-listener');
  const table = Buffer.alloc(length);
  if (network.GetExtendedTcpTable(ptr(table), ptr(size), false, 2, 3, 0)) throw Error('managed-windows-listener');
  const count = table.readUInt32LE();
  if (count > (length - 4) / 24) throw Error('managed-windows-listener');
  let matches = 0;
  for (let index = 0; index < count; index++) {
    const offset = 4 + index * 24;
    if (table.readUInt32LE(offset) === 2 && table.readUInt32LE(offset + 4) === 0x0100007f && table.readUInt16BE(offset + 8) === port) {
      if (table.readUInt32LE(offset + 20) !== pid) throw Error('managed-windows-listener');
      matches++;
    }
  }
  if (matches !== 1) throw Error('managed-windows-listener');
  return windowsOwnedProcess(pid, creation);
}
