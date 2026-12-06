/**
 * Request encryption for the Simshine cloud API.
 *
 * Reverse-engineered from `lib/arm64-v8a/libImageDecrypt.so` (unstripped, NDK r28,
 * links OpenSSL libcrypto):
 *
 *   JNI `Java_com_simshine_baselib_filter_HttpUtils_postBody(str, mode)` -> `body()` @ 0x70b58
 *     (http_utils.c:250-291) which uses:
 *       - `md5_to_lowercase_str()` @ 0x6ff74
 *       - `aes_encrypt()`        @ 0x70598 (http_utils.c:18-76)  EVP_aes_128_cbc + EVP_EncryptFinal_ex (PKCS#7),
 *                                                          then `base64_encode()` of the raw ciphertext (line 72)
 *                                                          and RETURNS that Base64 text
 *       - `base64_encode()`      @ 0x7074c (http_utils.c:185-200) OpenSSL BIO_f_base64 with
 *                                                          BIO_FLAGS_BASE64_NO_NL (0x100) => single-line standard Base64
 *
 * `body()` therefore Base64-encodes the AES output a SECOND time (line 282): the wire value is
 * `base64(utf8(base64(aes_cbc_pkcs7(plain))))` -- a DOUBLE Base64. The AES output is treated as a
 * C string (`strlen`) between the two encodings, which is only valid because it is Base64 text.
 *
 * Wire format (the app puts the result into the `data=` query parameter, see
 * `ParameterEncodeUtil.b()` / `e()`):
 *
 *   params : `k=URLEncoder(v)&...`          -- ParameterEncodeUtil.a(): keys are NOT encoded, values are
 *   core   : `${params}&reqType=${mode}&timestamp=${tsSeconds}`   (`%s&reqType=%d&timestamp=%ld`)
 *   sign   : md5_hex_lower(core + SALT)
 *   plain  : `${core}&sign=${sign}`         (`%s&sign=%s`)
 *   inner  : base64(AES-128-CBC-PKCS7(plain, AES_KEY, AES_IV))
 *   outer  : base64(utf8(inner))            <- what postBody() returns
 *
 * Pure `node:crypto`; no external dependencies.
 */
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";

/** Sign pepper from libImageDecrypt.so `.rodata` (48 ASCII bytes). */
export const SALT = "afnaongonbqwetoqhqnobaobgabfa#321iadsf7#dg164961";

/** AES-128 key (`abcmdfgabcdefg88`, 16 bytes). */
export const AES_KEY = Buffer.from("abcmdfgabcdefg88", "utf8");

/** AES-CBC IV (`16-Bytes--String`, 16 bytes). Fixed IV -- identical to the native code. */
export const AES_IV = Buffer.from("16-Bytes--String", "utf8");

/** `reqType` value embedded in the signed payload. The app uses 1 and 2 (see `ta.c.j` / `ParameterEncodeUtil`). */
export type PackMode = 1 | 2;

/**
 * Exact equivalent of `java.net.URLEncoder.encode(value, "UTF-8")`:
 * keeps `A-Z a-z 0-9 . - * _`, encodes a space as `+`, everything else as `%XX` (uppercase hex)
 * over the UTF-8 bytes. This is what `ParameterEncodeUtil.a()` applies to every VALUE.
 */
function urlEncodeJava(value: string): string {
  // encodeURIComponent already leaves `A-Z a-z 0-9 - _ . ! ~ * ' ( )` untouched and emits
  // uppercase %XX for everything else; re-map the handful of characters where the two differ.
  return encodeURIComponent(value)
    .replace(/[!'()~]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+");
}

/**
 * Serialize key-value params the way the app does before calling `postBody`
 * (`ParameterEncodeUtil.a()`): `${key}=${URLEncoder(value)}` joined by `&`.
 *
 * - Keys are emitted raw (the app never encodes keys).
 * - Values follow Java `URLEncoder` UTF-8 semantics (space -> `+`, `*` kept).
 * - Keys are sorted (`Array.prototype.sort` order) so the output -- and therefore the MD5
 *   signature -- is deterministic regardless of object insertion order. The server only checks
 *   the signature against the string it receives, so the order itself is not significant.
 * - An empty map yields `""`, exactly like the app (and `postBody("")` then starts with `&reqType=`).
 * - Throws `URIError` on lone surrogates (via `encodeURIComponent`); well-formed strings never throw.
 */
export function serializeParams(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((key) => `${key}=${urlEncodeJava(params[key])}`)
    .join("&");
}

/**
 * Exact equivalent of `Java_com_simshine_baselib_filter_HttpUtils_postBody(str, mode)`:
 * 1. ts = tsOverride ?? Math.floor(Date.now() / 1000)
 * 2. core = `${params}&reqType=${mode}&timestamp=${ts}`
 * 3. sign = md5_hex_lower(core + SALT)
 * 4. plain = `${core}&sign=${sign}`
 * 5. ct = AES-128-CBC (PKCS7 padding) encrypt(plain, AES_KEY, AES_IV)
 * 6. inner = ct.toString("base64")
 * 7. outer = Buffer.from(inner, "utf8").toString("base64")  // DOUBLE Base64!
 *
 * Deterministic for a given (params, mode, ts). Pass `tsOverride` to make requests reproducible.
 * `mode` is validated at runtime (the native code accepts any int; the contract is 1 | 2).
 */
export function postBody(params: string, mode: PackMode, tsOverride?: number): string {
  if (mode !== 1 && mode !== 2) {
    throw new RangeError(`postBody: mode must be 1 or 2, got ${String(mode)}`);
  }
  const ts = tsOverride ?? Math.floor(Date.now() / 1000);
  const core = `${params}&reqType=${mode}&timestamp=${ts}`;
  const sign = createHash("md5").update(core + SALT, "utf8").digest("hex");
  const plain = `${core}&sign=${sign}`;

  const cipher = createCipheriv("aes-128-cbc", AES_KEY, AES_IV); // default autoPadding = PKCS7
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const inner = ct.toString("base64");
  return Buffer.from(inner, "utf8").toString("base64");
}

/**
 * Byte permutations applied to every 4-byte block of `base64(message)`
 * (`Op_Func` @ 0x1302a8, six entries `op_a`..`op_f` @ 0x6ed48..0x6ee34).
 *
 * Each native routine copies four input bytes into a destination buffer in the listed order and
 * writes a NUL at index 4. Only the four permuted bytes are consumed by the caller.
 */
const COMMAND_PERMUTATIONS: readonly (readonly [number, number, number, number])[] = [
  [1, 0, 2, 3], // op_a
  [2, 1, 0, 3], // op_b
  [3, 1, 2, 0], // op_c
  [0, 2, 1, 3], // op_d
  [0, 3, 2, 1], // op_e
  [0, 1, 3, 2], // op_f
];

/**
 * Exact equivalent of `Java_com_simshine_baselib_filter_EncryptUtils_encrypt` @ 0x6e714
 * (`ImageDecrypt.c:211-246`, reachable from Kotlin as `EncryptUtils.a(message, deviceId, true)`).
 *
 * The native code:
 *   1. `b64 = base64_encode(message, strlen(message))` (OpenSSL BIO_f_base64, NO_NL -> standard
 *      padded Base64);
 *   2. writes `deviceId[2]` as the first output byte;
 *   3. walks `b64` four bytes at a time. For block `j` with `c = deviceId[j % strlen(deviceId)]`:
 *        `idx1 = c % 6`                       (http_utils.c:227)
 *        `idx2 = floor(c / 10) % 6`           (`(c * 0xcd) >> 11`, then mod 6; http_utils.c:228)
 *        if `idx1 == idx2`: `idx1 = (idx1 + 1) % 6`  (csinc/csel @ 0x6e8a0-0x6e8c0)
 *        `block = OP[idx2](OP[idx1](block))`  (http_utils.c:235-236)
 *      and appends the four permuted bytes;
 *   4. NUL-terminates and returns `NewStringUTF`.
 *
 * Because the trailing NUL of each temporary four-byte string is overwritten by the next block,
 * the final result is exactly `deviceId[2] + permuted_base64`. Commands are ASCII, so the native
 * modified-UTF-8 `GetStringUTFChars` and Node's UTF-8 encoding agree.
 *
 * `message` is the plaintext command (`UYTKZ,UP,<phone>`, `FORCE_RGB,1`, ...); `deviceId` is the
 * camera's `deviceId` (the APK's `IOTCamera.N0()`).
 */
export function encryptDeviceCommand(message: string, deviceId: string): string {
  const deviceBytes = Buffer.from(deviceId, "utf8");
  const encoded = Buffer.from(Buffer.from(message, "utf8").toString("base64"), "latin1");
  const groupCount = Math.ceil(encoded.length / 4);

  // `malloc(strlen(base64) | 1)`: one leading device byte + four bytes per block + trailing NUL.
  const output = Buffer.alloc(1 + groupCount * 4 + 1);
  output[0] = deviceBytes[2] ?? 0;

  for (let group = 0; group < groupCount; group += 1) {
    // Native `strlen(deviceId) == 0` would divide by zero; an empty id cannot occur in practice.
    const keyByte = deviceBytes.length > 0 ? (deviceBytes[group % deviceBytes.length] as number) : 0;
    let firstIndex = keyByte % 6;
    const secondIndex = Math.floor((keyByte * 0xcd) / 0x800) % 6;
    if (firstIndex === secondIndex) firstIndex = (firstIndex + 1) % 6;

    const block = encoded.subarray(group * 4, group * 4 + 4);
    const first = permuteCommandBlock(block, COMMAND_PERMUTATIONS[firstIndex] as readonly number[]);
    const second = permuteCommandBlock(first, COMMAND_PERMUTATIONS[secondIndex] as readonly number[]);
    output.set(second, 1 + group * 4);
  }

  output[output.length - 1] = 0;
  // latin1 keeps one JS char per native byte; Base64/device ids are ASCII in practice.
  // Drop the NUL terminator: `NewStringUTF` stops there.
  return output.subarray(0, output.length - 1).toString("latin1");
}

/**
 * Exact equivalent of `decryptBaby` in `libImageDecrypt.so` (`ImageDecrypt.c`, the inverse of
 * `EncryptUtils.encrypt` above) for cloud media (event snapshots / moment videos fetched from OSS).
 *
 * Layout of an encrypted object:
 *   `[key[2]] [permuted block 0] [permuted block 1] ... [permuted block N-1] [verbatim remainder]`
 * i.e. `prefixLen = 1 + 4 * N` bytes of scrambled header followed by the untouched body.
 *
 * Per 4-byte block `k` with `c = key[k % len(key)]`:
 *   `a = c % 6`, `b = floor(c / 10) % 6`; if `a == b` then `a = (a + 1) % 6`
 *   plain = OP[a](OP[b](cipher))           (every OP entry is a transposition, hence self-inverse)
 *
 * Decision table (matches the native code's early-outs):
 * - `prefixLen <= 0` or no key        -> `buf` verbatim (nothing to decrypt)
 * - key shorter than 3 bytes, empty input, or `buf[0] != key[2]` -> `buf` verbatim: the object is
 *   unencrypted plaintext (a JPEG/PNG/MP4 cannot start with the key's marker byte by accident)
 * - otherwise `prefixLen` must be `1 + 4N` with `N >= 1` and fit inside `buf`, else
 *   `Error("invalid encrypted media header")` is thrown.
 *
 * The permutation table is the native `Op_Func` table shared with {@link encryptDeviceCommand}.
 */
export function decryptCloudMedia(buf: Buffer, prefixLen: number, keyStr: string): Buffer {
  if (prefixLen <= 0 || !keyStr) return buf;
  const keyBuf = Buffer.from(keyStr, "utf8");
  if (keyBuf.length < 3 || buf.length === 0 || buf[0] !== keyBuf[2]) return buf;
  if (prefixLen < 5 || (prefixLen - 1) % 4 !== 0 || buf.length < prefixLen) {
    throw new Error("invalid encrypted media header");
  }

  const out = Buffer.allocUnsafe(buf.length - 1);
  const blocks = (prefixLen - 1) / 4;
  for (let k = 0; k < blocks; k += 1) {
    const c = keyBuf[k % keyBuf.length] as number;
    const b = Math.floor(c / 10) % 6;
    let a = c % 6;
    if (a === b) a = (a + 1) % 6;

    const cipher = buf.subarray(1 + k * 4, 1 + (k + 1) * 4);
    const tmp = permuteCommandBlock(cipher, COMMAND_PERMUTATIONS[b] as readonly number[]);
    out.set(permuteCommandBlock(tmp, COMMAND_PERMUTATIONS[a] as readonly number[]), k * 4);
  }
  // Everything past the scrambled prefix is stored verbatim.
  buf.copy(out, prefixLen - 1, prefixLen);
  return out;
}

function permuteCommandBlock(
  block: Buffer,
  permutation: readonly number[],
): Buffer {
  const out = Buffer.allocUnsafe(4);
  for (let index = 0; index < 4; index += 1) {
    out[index] = block[permutation[index] as number] ?? 0;
  }
  return out;
}

/**
 * Inverse of {@link postBody} for unit-test verification & debugging:
 * Base64 decode twice -> AES-128-CBC-PKCS7 decrypt -> plaintext string.
 *
 * Throws if `cipher` is not a well-formed `postBody` output (bad padding / wrong key or IV).
 */
export function decryptPostBodyForTest(cipher: string): string {
  const inner = Buffer.from(cipher, "base64").toString("utf8");
  const ct = Buffer.from(inner, "base64");
  const decipher = createDecipheriv("aes-128-cbc", AES_KEY, AES_IV);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
  return plain.toString("utf8");
}
