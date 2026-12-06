import { FFIType, dlopen, read, toArrayBuffer } from "bun:ffi";

/**
 * The Win32 security calls behind owner-only secret files. They replace two
 * `icacls` runs per write: a process start on Windows slows tenfold once the
 * CPU is oversubscribed, and every store write paid for two. The libraries
 * are bound on first use, which only Windows code paths reach. Each method
 * throws when Windows refuses.
 */
export interface AclApi {
  /** The binary SID of the account this process runs as, from its token. */
  currentUserSid(): Uint8Array;
  /** Make `sid` the only principal on `file`: inheritance off, one full-control ACE. */
  grantOnly(file: string, sid: Uint8Array): void;
  /**
   * The SID of each ACE in `file`'s DACL, in order, or `undefined` for a null
   * DACL (open to everyone). An ACE of a kind that does not carry its SID
   * after the access mask reads as an empty SID, which matches no account.
   */
  aceSids(file: string): Uint8Array[] | undefined;
}

const SE_FILE_OBJECT = 1;
const DACL_SECURITY_INFORMATION = 0x4;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x8000_0000;
const ACL_REVISION = 2;
/** `FILE_ALL_ACCESS`: what `icacls` grants as `F`. */
const FILE_ALL_ACCESS = 0x1f_01ff;
/** `SECURITY_MAX_SID_SIZE` */
const MAX_SID_BYTES = 68;
const TOKEN_QUERY = 0x8;
/** `TOKEN_INFORMATION_CLASS.TokenUser` */
const TOKEN_USER = 1;
/** `GetCurrentProcess()`: the pseudo-handle -1 as a 64-bit value. */
const CURRENT_PROCESS = 0xffff_ffff_ffff_ffffn;
/** ACE types whose SID follows the header and the access mask: allowed, denied, and their callback forms. */
const PLAIN_ACE_TYPES = new Set([0x0, 0x1, 0x9, 0xa]);
/** `sizeof(ACL)`, and the offset of an ACE's SID (`ACE_HEADER` + `ACCESS_MASK`). */
const ACL_HEADER_BYTES = 8;
const ACE_SID_OFFSET = 8;

const { ptr, i32, u32, u64 } = FFIType;

function open() {
  const advapi = dlopen("advapi32.dll", {
    OpenProcessToken: { args: [u64, u32, ptr], returns: i32 },
    GetTokenInformation: { args: [u64, u32, ptr, u32, ptr], returns: i32 },
    GetLengthSid: { args: [ptr], returns: u32 },
    InitializeAcl: { args: [ptr, u32, u32], returns: i32 },
    AddAccessAllowedAce: { args: [ptr, u32, u32, ptr], returns: i32 },
    SetNamedSecurityInfoW: {
      args: [ptr, u32, u32, ptr, ptr, ptr, ptr],
      returns: u32,
    },
    GetNamedSecurityInfoW: {
      args: [ptr, u32, u32, ptr, ptr, ptr, ptr, ptr],
      returns: u32,
    },
    GetAce: { args: [ptr, u32, ptr], returns: i32 },
  }).symbols;
  const kernel = dlopen("kernel32.dll", {
    CloseHandle: { args: [u64], returns: i32 },
    LocalFree: { args: [ptr], returns: ptr },
  }).symbols;
  return { advapi, kernel };
}

/** `text` as a NUL-terminated UTF-16LE string. */
function wide(text: string): Buffer {
  return Buffer.from(`${text}\0`, "utf16le");
}

let loaded: AclApi | undefined;

/** The Win32 ACL calls, bound on first use. */
export function windowsAcl(): AclApi {
  loaded ??= bind();
  return loaded;
}

function bind(): AclApi {
  const { advapi, kernel } = open();
  /** The process's account never changes, so it is read once. */
  let user: Uint8Array | undefined;
  return {
    currentUserSid() {
      if (user !== undefined) return user;
      const token = new BigUint64Array(1);
      if (!advapi.OpenProcessToken(CURRENT_PROCESS, TOKEN_QUERY, token))
        throw new Error("OpenProcessToken failed");
      try {
        // `TOKEN_USER` (a SID pointer and its attributes, 16 bytes) and the
        // SID it points at, which Windows places right after it.
        const info = new BigUint64Array(Math.ceil((16 + MAX_SID_BYTES) / 8));
        const written = new Uint32Array(1);
        if (
          !advapi.GetTokenInformation(
            token[0] ?? 0n,
            TOKEN_USER,
            info,
            info.byteLength,
            written,
          )
        )
          throw new Error("GetTokenInformation failed");
        const sid = info[0] ?? 0n;
        user = new Uint8Array(
          toArrayBuffer(sid, 0, advapi.GetLengthSid(sid)).slice(0),
        );
        return user;
      } finally {
        kernel.CloseHandle(token[0] ?? 0n);
      }
    },

    grantOnly(file, sid) {
      // `sizeof(ACL)` + `sizeof(ACCESS_ALLOWED_ACE)` - `sizeof(DWORD)` + the
      // SID, rounded up to a DWORD.
      const bytes = (ACL_HEADER_BYTES + ACE_SID_OFFSET + sid.length + 3) & ~3;
      const acl = new Uint8Array(bytes);
      if (
        !advapi.InitializeAcl(acl, bytes, ACL_REVISION) ||
        !advapi.AddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, sid)
      )
        throw new Error("could not build the owner-only ACL");
      const status = advapi.SetNamedSecurityInfoW(
        wide(file),
        SE_FILE_OBJECT,
        PROTECTED_DACL_SECURITY_INFORMATION + DACL_SECURITY_INFORMATION,
        null,
        null,
        acl,
        null,
      );
      if (status !== 0)
        throw new Error(`SetNamedSecurityInfoW failed with ${status}`);
    },

    aceSids(file) {
      const dacl = new BigUint64Array(1);
      const descriptor = new BigUint64Array(1);
      const status = advapi.GetNamedSecurityInfoW(
        wide(file),
        SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION,
        null,
        null,
        dacl,
        null,
        descriptor,
      );
      if (status !== 0)
        throw new Error(`GetNamedSecurityInfoW failed with ${status}`);
      try {
        const list = dacl[0] ?? 0n;
        if (list === 0n) return undefined;
        const count = read.u16(list, 4); // ACL.AceCount
        const ace = new BigUint64Array(1);
        const sids: Uint8Array[] = [];
        for (let index = 0; index < count; index++) {
          if (!advapi.GetAce(list, index, ace))
            throw new Error(`GetAce failed at ${index}`);
          const at = ace[0] ?? 0n;
          if (!PLAIN_ACE_TYPES.has(read.u8(at, 0))) {
            sids.push(new Uint8Array());
            continue;
          }
          const sid = at + BigInt(ACE_SID_OFFSET);
          // A copy: the descriptor's memory is freed below.
          sids.push(
            new Uint8Array(
              toArrayBuffer(sid, 0, advapi.GetLengthSid(sid)).slice(0),
            ),
          );
        }
        return sids;
      } finally {
        kernel.LocalFree(descriptor[0] ?? 0n);
      }
    },
  };
}
