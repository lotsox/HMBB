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
