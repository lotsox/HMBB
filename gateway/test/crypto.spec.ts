/**
 * Unit tests for gateway/src/crypto.ts and gateway/src/commands.ts.
 *
 * Crypto tests verify postBody() three independent ways:
 *   1. Known-answer vectors (KAT_*) generated with the OpenSSL CLI + md5sum -- the same libcrypto
 *      that libImageDecrypt.so links -- NOT with the module under test:
 *        core="${params}&reqType=${mode}&timestamp=${ts}"; sign=$(printf '%s' "${core}${SALT}" | md5sum)
 *        inner=$(printf '%s' "${core}&sign=${sign}" | openssl enc -aes-128-cbc -K $KEY -iv $IV -base64 -A)
 *        outer=$(printf '%s' "$inner" | base64 -w0)
 *   2. Independent re-derivation with raw node:crypto primitives (helpers below, written from scratch).
 *   3. Structural checks of the DOUBLE Base64 wrapping.
 */
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  AES_IV,
  AES_KEY,
  SALT,
  decryptCloudMedia,
  decryptPostBodyForTest,
  encryptDeviceCommand,
  postBody,
  serializeParams,
} from "../src/crypto.js";
import {
  DEFAULT_CHANNEL,
  DEFAULT_QUALITY,
  buildCommandMessage,
  buildXp2pCmdPayload,
  buildXp2pLiveUrl,
  type CameraCommand,
} from "../src/commands.js";

// ---------------------------------------------------------------------------------------
// Known-answer vectors (OpenSSL CLI, see header). Placeholder SALT/AES_KEY/AES_IV are the real
// values at runtime; matching these vectors proves the module's constants are the right ones.
// ---------------------------------------------------------------------------------------

/** params="username=admin&page=1", mode=1, ts=1700000000 */
const KAT_MODE1 = "UFZIdXV5eDhJWTRSMXU4b3ZZRlhJR0Z2d21kOGlkNEdVVTQ1c2k1eEtob2kyekQ4NHJmWEZ0WUljSE5NS1hONFg1ZVRERkFWTVk4ZUpNNHdncDZ5dU5IYTB6U2VOZVBkeXlMUFRYRENZa3FKaXRQM3BiYXUwTXVmQ013aTJlREo=";
/** params="username=admin&page=1", mode=2, ts=1700000000 */
const KAT_MODE2 =
  "UFZIdXV5eDhJWTRSMXU4b3ZZRlhJRFJHM0RFUEttQkp0SXR4Q0J3dzR5eEJJSXBxZFZ2RlpzamVwRzJYOHNQZWNJRUFGQ09DeG9iOGMxMkFCQjVBS0ZBUmR3NzE3NGhqNXhxbFI3OHJ4U3dBOVpZVGZJamtCUFZsditORmRTb3c=";
/** params="", mode=1, ts=1700000000 */
const KAT_MODE1_EMPTY_PARAMS =
  "VGlqVWd1Q3hFYXVhOGhmdmp0N2c3NnpLTkQvNHFRVnBaenVlU203KzhlMDNVeVV6SVJ4dG00L3hVQmFQcjh3d3FmeEhseE5yNThMekRIMFJvVHhYZ3ZKWVYwcmlqRi9MRU1yOVlrZEs5MG89";
/** params="nickname=%E6%B5%B7%E9%A9%AC%E7%88%B8%E7%88%B8+cam&seq=07", mode=2, ts=1234567890 */
const KAT_MODE2_ESCAPED =
  "cXl0MCtvVjRuZkpnUHVCSDJjN3UyenFJNzVDblNRdnM5Z29NVFFaMDY0cEptTlRjMTdsamZkcXp4cEJ3RlJPNGhySWRzckRWRDU5ampraStOeXpIVjdCcWgxRHJqNXp2ZS9mRmJ6cjlrMEI4OFNqc0t0Mi9oNEU4SU9tRkk4S1hBYlRzSFdQYzNnUzhRUTJta0xrR3FGWVN5bThoSmV0bEJ4TW5tdW5pTTJBPQ==";

const KAT_PARAMS = "username=admin&page=1";
const KAT_ESCAPED_PARAMS = "nickname=%E6%B5%B7%E9%A9%AC%E7%88%B8%E7%88%B8+cam&seq=07";
const KAT_TS = 1700000000;

const STANDARD_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

// ---------------------------------------------------------------------------------------
// Independent reference helpers (raw node:crypto, deliberately NOT using the module's functions).
// ---------------------------------------------------------------------------------------

function md5Hex(text: string): string {
  return createHash("md5").update(text, "utf8").digest("hex");
}

/** Plaintext `body()` signs and encrypts. */
function expectedPlain(params: string, mode: number, ts: number): string {
  const core = `${params}&reqType=${mode}&timestamp=${ts}`;
  return `${core}&sign=${md5Hex(core + SALT)}`;
}

function aes128CbcPkcs7EncryptRaw(plain: string): Buffer {
  const cipher = createCipheriv("aes-128-cbc", AES_KEY, AES_IV);
  return Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
}

function aes128CbcPkcs7DecryptRaw(ct: Buffer): string {
  const decipher = createDecipheriv("aes-128-cbc", AES_KEY, AES_IV);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

/** Peel the double Base64 by hand: outer -> inner text -> raw ciphertext bytes. */
function unwrapDoubleBase64(outer: string): { inner: string; ct: Buffer } {
  const inner = Buffer.from(outer, "base64").toString("utf8");
  const ct = Buffer.from(inner, "base64");
  return { inner, ct };
}

function assertKnownAnswer(outer: string, params: string, mode: 1 | 2, ts: number): void {
  const plain = expectedPlain(params, mode, ts);
  // Structure of the double encoding.
  expect(outer).toMatch(STANDARD_BASE64);
  expect(outer.length % 4).toBe(0);
  const { inner, ct } = unwrapDoubleBase64(outer);
  expect(inner).toMatch(STANDARD_BASE64);
  expect(ct.length).toBeGreaterThan(0);
  expect(ct.length % 16).toBe(0);
  // Independent decryption of the KAT yields the signed plaintext.
  expect(aes128CbcPkcs7DecryptRaw(ct)).toBe(plain);
  // Independent encryption reproduces the exact bytes (so the KAT is not merely self-consistent).
  expect(inner).toBe(aes128CbcPkcs7EncryptRaw(plain).toString("base64"));
  // And the module produces exactly this output.
  expect(postBody(params, mode, ts)).toBe(outer);
}

// =======================================================================================
// crypto.ts
// =======================================================================================

describe("crypto constants (from libImageDecrypt.so)", () => {
  it("SALT is 48 printable ASCII bytes", () => {
    expect(SALT).toHaveLength(48);
    expect(SALT).toMatch(/^[\x20-\x7e]+$/);
    expect(Buffer.byteLength(SALT, "utf8")).toBe(48);
  });

  it("AES_KEY is the 16-byte AES-128 key", () => {
    expect(AES_KEY).toHaveLength(16);
    expect(AES_KEY.toString("utf8")).toBe("abcmdfgabcdefg88");
  });

  it("AES_IV is the fixed 16-byte IV", () => {
    expect(AES_IV).toHaveLength(16);
    expect(AES_IV.toString("utf8")).toBe("16-Bytes--String");
  });
});

describe("serializeParams", () => {
  it("joins k=v pairs with & and sorts keys deterministically", () => {
    expect(serializeParams({ username: "admin", page: "1" })).toBe("page=1&username=admin");
  });

  it("is independent of insertion order", () => {
    expect(serializeParams({ b: "2", a: "1", c: "3" })).toBe(serializeParams({ c: "3", a: "1", b: "2" }));
    expect(serializeParams({ b: "2", a: "1", c: "3" })).toBe("a=1&b=2&c=3");
  });

  it("returns an empty string for an empty map (like ParameterEncodeUtil.a)", () => {
    expect(serializeParams({})).toBe("");
  });

  it("encodes values with Java URLEncoder semantics (space -> +)", () => {
    expect(serializeParams({ q: "a b&c=d?e#f/g+h%i" })).toBe("q=a+b%26c%3Dd%3Fe%23f%2Fg%2Bh%25i");
  });

  it("keeps exactly the characters java.net.URLEncoder keeps: A-Z a-z 0-9 . - * _", () => {
    expect(serializeParams({ v: "safe-._*" })).toBe("v=safe-._*");
  });

  it("percent-encodes the characters encodeURIComponent would leave alone (! ' ( ) ~)", () => {
    expect(serializeParams({ v: "!'()~" })).toBe("v=%21%27%28%29%7E");
  });

  it("encodes non-ASCII as uppercase UTF-8 percent-escapes", () => {
    expect(serializeParams({ v: "é中😀" })).toBe("v=%C3%A9%E4%B8%AD%F0%9F%98%80");
  });

  it("does not encode keys (the app never encodes keys)", () => {
    expect(serializeParams({ "k y": "v" })).toBe("k y=v");
  });

  it("throws URIError on lone surrogates", () => {
    expect(() => serializeParams({ v: "\uD800" })).toThrow(URIError);
  });
});

describe("postBody", () => {
  it("matches the OpenSSL known-answer vector for mode 1", () => {
    assertKnownAnswer(KAT_MODE1, KAT_PARAMS, 1, KAT_TS);
  });

  it("matches the OpenSSL known-answer vector for mode 2", () => {
    assertKnownAnswer(KAT_MODE2, KAT_PARAMS, 2, KAT_TS);
  });

  it("matches the OpenSSL known-answer vector for empty params (core starts with '&reqType=')", () => {
    assertKnownAnswer(KAT_MODE1_EMPTY_PARAMS, "", 1, KAT_TS);
    expect(decryptPostBodyForTest(KAT_MODE1_EMPTY_PARAMS)).toMatch(/^&reqType=1&timestamp=1700000000&sign=[0-9a-f]{32}$/);
  });

  it("matches the OpenSSL known-answer vector with percent-escaped / '+' params", () => {
    assertKnownAnswer(KAT_MODE2_ESCAPED, KAT_ESCAPED_PARAMS, 2, 1234567890);
  });

  it.each<[1 | 2]>([[1], [2]])("mode %i: double-Base64 decodes and AES-128-CBC decrypts to the signed plaintext", (mode) => {
    const params = serializeParams({ username: "tester", password: "p w&d=", nickname: "海马爸比" });
    const out = postBody(params, mode, KAT_TS);

    const { inner, ct } = unwrapDoubleBase64(out);
    expect(inner).not.toBe(out); // genuinely two layers
    expect(ct.length % 16).toBe(0);
    const plain = aes128CbcPkcs7DecryptRaw(ct);
    expect(plain).toBe(expectedPlain(params, mode, KAT_TS));
    expect(decryptPostBodyForTest(out)).toBe(plain);
    expect(plain).toContain(`&reqType=${mode}&timestamp=${KAT_TS}&sign=`);
  });

  it("embeds sign = md5_hex_lower(core + SALT)", () => {
    for (const mode of [1, 2] as const) {
      const plain = decryptPostBodyForTest(postBody(KAT_PARAMS, mode, KAT_TS));
      const core = `${KAT_PARAMS}&reqType=${mode}&timestamp=${KAT_TS}`;
      const sign = md5Hex(core + SALT);
      expect(sign).toMatch(/^[0-9a-f]{32}$/);
      expect(plain).toBe(`${core}&sign=${sign}`);
    }
  });

  it("mode 1 vs mode 2 differ only in reqType (and therefore in sign and ciphertext)", () => {
    const p1 = decryptPostBodyForTest(postBody(KAT_PARAMS, 1, KAT_TS));
    const p2 = decryptPostBodyForTest(postBody(KAT_PARAMS, 2, KAT_TS));
    expect(p1).toContain("&reqType=1&");
    expect(p2).toContain("&reqType=2&");
    expect(p1).not.toBe(p2);
    expect(p1.replace("reqType=1", "reqType=2").replace(/&sign=[0-9a-f]{32}$/, "")).toBe(
      p2.replace(/&sign=[0-9a-f]{32}$/, ""),
    );
    expect(p1.match(/&sign=([0-9a-f]{32})$/)?.[1]).not.toBe(p2.match(/&sign=([0-9a-f]{32})$/)?.[1]);
    expect(postBody(KAT_PARAMS, 1, KAT_TS)).not.toBe(postBody(KAT_PARAMS, 2, KAT_TS));
  });

  it("is deterministic for identical input and sensitive to tsOverride", () => {
    expect(postBody(KAT_PARAMS, 1, KAT_TS)).toBe(postBody(KAT_PARAMS, 1, KAT_TS));
    expect(postBody(KAT_PARAMS, 1, KAT_TS)).not.toBe(postBody(KAT_PARAMS, 1, KAT_TS + 1));
    expect(decryptPostBodyForTest(postBody(KAT_PARAMS, 1, KAT_TS + 1))).toContain(`timestamp=${KAT_TS + 1}&`);
  });

  it("uses Math.floor(Date.now() / 1000) when tsOverride is omitted", () => {
    const before = Math.floor(Date.now() / 1000);
    const plain = decryptPostBodyForTest(postBody(KAT_PARAMS, 2));
    const after = Math.floor(Date.now() / 1000);
    const ts = Number(/&timestamp=(\d+)&/.exec(plain)?.[1]);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
    expect(plain).toBe(expectedPlain(KAT_PARAMS, 2, ts));
  });

  it("rejects modes other than 1 | 2", () => {
    expect(() => postBody(KAT_PARAMS, 0 as 1, KAT_TS)).toThrow(RangeError);
    expect(() => postBody(KAT_PARAMS, 3 as 2, KAT_TS)).toThrow(/mode must be 1 or 2/);
  });
});

describe("decryptPostBodyForTest", () => {
  it("round-trips postBody output for arbitrary params", () => {
    for (const params of ["", "a=1", serializeParams({ x: "y z", n: "1" }), "k=%2Bv&junk"]) {
      expect(decryptPostBodyForTest(postBody(params, 1, KAT_TS))).toBe(expectedPlain(params, 1, KAT_TS));
    }
  });

  it("throws on a ciphertext whose length is not a block multiple", () => {
    const inner = Buffer.alloc(20, 0x41).toString("base64"); // 20 bytes: not a multiple of 16
    const tampered = Buffer.from(inner, "utf8").toString("base64");
    expect(() => decryptPostBodyForTest(tampered)).toThrow();
  });

  it("does not return the original plaintext when inner bytes are corrupted", () => {
    const { inner } = unwrapDoubleBase64(postBody(KAT_PARAMS, 1, KAT_TS));
    const corrupted = (inner[0] === "A" ? "B" : "A") + inner.slice(1);
    const tampered = Buffer.from(corrupted, "utf8").toString("base64");
    const result = decryptPostBodyForTest(tampered);
    expect(result).not.toBe(expectedPlain(KAT_PARAMS, 1, KAT_TS));
  });
});

// =======================================================================================
// EncryptUtils.encrypt (device-keyed command encryption)
// =======================================================================================

/**
 * Independent re-derivation from the native disassembly (`0x6e714`), written separately from the
 * module: Base64 the message, prefix `deviceId[2]`, then compose `OP[idx2](OP[idx1](block))` for
 * every 4-byte block using the six `op_a`..`op_f` permutations from `.rodata`/relocations.
 */
const OP_PERMUTATIONS: ReadonlyArray<readonly number[]> = [
  [1, 0, 2, 3],
  [2, 1, 0, 3],
  [3, 1, 2, 0],
  [0, 2, 1, 3],
  [0, 3, 2, 1],
  [0, 1, 3, 2],
];

function referenceEncryptDeviceCommand(message: string, deviceId: string): string {
  const encoded = Buffer.from(Buffer.from(message, "utf8").toString("base64"), "latin1");
  const device = Buffer.from(deviceId, "utf8");
  const out: number[] = [device[2] ?? 0];

  for (let group = 0; group < encoded.length / 4; group += 1) {
    const keyByte = device[group % device.length] as number;
    let firstIndex = keyByte % 6;
    const secondIndex = Math.floor((keyByte * 0xcd) / 0x800) % 6;
    if (firstIndex === secondIndex) firstIndex = (firstIndex + 1) % 6;

    const block = [...encoded.subarray(group * 4, group * 4 + 4)];
    const first = (OP_PERMUTATIONS[firstIndex] as readonly number[]).map(index => block[index]);
    const second = (OP_PERMUTATIONS[secondIndex] as readonly number[]).map(index => first[index]);
    out.push(...(second as number[]));
  }

  return Buffer.from(out).toString("latin1");
}

function outputHex(text: string): string {
  return Buffer.from(text, "latin1").toString("hex");
}

describe("encryptDeviceCommand (EncryptUtils.encrypt @ 0x6e714)", () => {
  // Hex (not raw text) keeps these vectors readable in source without terminal redaction.
  it.each([
    ["FORCE_RGB,1", "DEV-TENCENT", "566b5339525651306643646b554c3d4445"],
    ["SET_LED,1", "abc", "63565530554678305852777843"],
    ["UYTKZ,UP,12345678901", "DEV-TENCENT", "5656556c566f533173734156564d7a5449324e5544674e7a35454d443d"],
    ["", "DEVICE-0", "56"],
  ])("matches the native byte layout for %j / %j", (message, deviceId, expectedHex) => {
    expect(outputHex(encryptDeviceCommand(message, deviceId))).toBe(expectedHex);
  });

  it("matches the independent disassembly re-derivation for many messages/device ids", () => {
    const messages = [
      "",
      "1",
      "FORCE_RGB,0",
      "FORCE_RGB,1",
      "SET_LED,0",
      "PTZ_TRACK,2",
      "CRY_DETECT_SENSE,1",
      "SLEEP_TRACKING,1",
      "DISABLE_LOGO_DISP,1",
      "UISPC,3,1",
      "UYTKZ,UP,13800000000",
      "UYTKZ,DOWN,13800138000",
      "a".repeat(129),
    ];
    const deviceIds = ["abc", "DEV-TENCENT", "DEVICE-0", "P2P_DEVICE_1234567890", "设备-1"];
    for (const message of messages) {
      for (const deviceId of deviceIds) {
        expect(encryptDeviceCommand(message, deviceId)).toBe(
          referenceEncryptDeviceCommand(message, deviceId),
        );
      }
    }
  });

  it("uses deviceId[2] as the first byte and emits exactly one byte per Base64 char", () => {
    for (const message of ["SET_LED,1", "FORCE_RGB,1", "UYTKZ,LEFT,13800138000"]) {
      const encrypted = encryptDeviceCommand(message, "DEV-TENCENT");
      expect(encrypted[0]).toBe("V"); // "DEV..." -> index 2
      expect(encrypted).toHaveLength(1 + Buffer.from(message).toString("base64").length);
    }
    expect(encryptDeviceCommand("SET_LED,1", "ABC")).toHaveLength(1 + Buffer.from("SET_LED,1").toString("base64").length);
  });

  it("is deterministic but changes with the device id and never contains the plaintext", () => {
    const first = encryptDeviceCommand("FORCE_RGB,1", "DEVICE-A");
    expect(encryptDeviceCommand("FORCE_RGB,1", "DEVICE-A")).toBe(first);
    expect(encryptDeviceCommand("FORCE_RGB,1", "AAAAAA-A")).not.toBe(first);
    expect(first).not.toContain("FORCE_RGB,1");
  });

  it("never emits a NUL terminator as part of the returned string", () => {
    const encrypted = encryptDeviceCommand("FORCE_RGB,1", "DEV-TENCENT");
    expect(encrypted.includes("\0")).toBe(false);
    expect(encrypted).toHaveLength(1 + Buffer.from("FORCE_RGB,1").toString("base64").length);
  });
});

// =======================================================================================
// decryptCloudMedia (decryptBaby prefix decryption for OSS snapshots / moment videos)
// =======================================================================================

/**
 * Independent re-derivation of the encryptor whose output `decryptBaby` inverts, written from
 * the layout contract and NOT via the module: `key[2]` marker, then per 4-byte block
 * `OP[b](OP[a](block))` (every OP is a transposition, so it is its own inverse and the decrypt
 * order `OP[a](OP[b](cipher))` undoes it), then the verbatim remainder.
 */
function referenceEncryptCloudMedia(plain: Buffer, prefixLen: number, key: string): Buffer {
  const keyBuf = Buffer.from(key, "utf8");
  const out = Buffer.alloc(plain.length + 1);
  out[0] = keyBuf[2] as number;
  for (let k = 0; k < (prefixLen - 1) / 4; k += 1) {
    const c = keyBuf[k % keyBuf.length] as number;
    const b = Math.floor(c / 10) % 6;
    let a = c % 6;
    if (a === b) a = (a + 1) % 6;
    const block = plain.subarray(k * 4, k * 4 + 4);
    const first = (OP_PERMUTATIONS[a] as readonly number[]).map(index => block[index]);
    const second = (OP_PERMUTATIONS[b] as readonly number[]).map(index => first[index]);
    out.set(second, 1 + k * 4);
  }
  plain.copy(out, prefixLen, prefixLen - 1);
  return out;
}

function jpegLike(size: number, seed = 0x41): Buffer {
  const body = Buffer.alloc(size, seed);
  body[0] = 0xff;
  body[1] = 0xd8;
  body[2] = 0xff;
  body[3] = 0xe0;
  body[size - 2] = 0xff;
  body[size - 1] = 0xd9;
  return body;
}

describe("decryptCloudMedia (decryptBaby)", () => {
  // Hand-computed vector: key "abc" -> marker 'c'; block 0 uses 'a' (a=1, b=3), block 1 uses 'b'
  // (a=2, b=3). cipher = OP[3](OP[1](10 20 30 40)) || OP[3](OP[2](01 02 03 04)) || verbatim.
  const KAT_CIPHER = Buffer.from("633010204004030201ffd8ffd9", "hex");
  const KAT_PLAIN = Buffer.from("1020304001020304ffd8ffd9", "hex");

  it("matches the hand-computed known-answer vector", () => {
    expect(KAT_CIPHER).toHaveLength(13);
    expect(decryptCloudMedia(KAT_CIPHER, 9, "abc").equals(KAT_PLAIN)).toBe(true);
  });

  it("round-trips the independent encryptor for many keys, prefix lengths and payloads", () => {
    const keys = ["abc", "DEVICE-0", "APd", "<Pd", "Pd<", "secret-name-0123456789", "海马爸比", "x".repeat(40)];
    const prefixLens = [5, 9, 13, 33, 65, 257];
    const payloads = [jpegLike(64), jpegLike(1024, 0x7f), Buffer.concat([jpegLike(300), Buffer.from("tail-must-stay-verbatim")])];
    let combinations = 0;
    for (const key of keys) {
      for (const prefixLen of prefixLens) {
        for (const plain of payloads) {
          // A prefix can only cover as many bytes as the object has.
          if (plain.length < prefixLen - 1) continue;
          combinations += 1;
          const cipher = referenceEncryptCloudMedia(plain, prefixLen, key);
          const out = decryptCloudMedia(cipher, prefixLen, key);
          expect(out.equals(plain)).toBe(true);
        }
      }
    }
    expect(combinations).toBeGreaterThan(0);
  });

  it("exercises every OP table entry and the a === b adjustment across all ASCII key bytes", () => {
    const aIndices = new Set<number>();
    const bIndices = new Set<number>();
    let adjusted = 0;
    // Bytes 0..127 survive `latin1 -> utf8` round-trips, so `key[2] === c` holds exactly.
    for (let c = 0; c < 128; c += 1) {
      let a = c % 6;
      const b = Math.floor(c / 10) % 6;
      if (a === b) {
        a = (a + 1) % 6;
        adjusted += 1;
      }
      aIndices.add(a);
      bIndices.add(b);
      const key = Buffer.from([0x30, 0x31, c, 0x32]).toString("latin1"); // key[2] === c
      expect(Buffer.from(key, "utf8")[2]).toBe(c);
      const plain = jpegLike(64, c || 1);
      const cipher = referenceEncryptCloudMedia(plain, 65, key);
      expect(decryptCloudMedia(cipher, 65, key).equals(plain)).toBe(true);
    }
    expect([...aIndices].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...bIndices].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(adjusted).toBeGreaterThan(0);
  });

  it("round-trips keys whose third byte is a multi-byte UTF-8 sequence", () => {
    for (const key of ["abé", "aé", "a😀", "中", "ab中", "海马爸比"]) {
      const plain = jpegLike(300, 0x5a);
      const cipher = referenceEncryptCloudMedia(plain, 33, key);
      expect(decryptCloudMedia(cipher, 33, key).equals(plain)).toBe(true);
      // The marker is the raw UTF-8 byte at index 2, not a character.
      expect(cipher[0]).toBe(Buffer.from(key, "utf8")[2]);
    }
  });

  it("strips exactly the marker byte, unscrambles only the prefix and copies the remainder verbatim", () => {
    const plain = jpegLike(200);
    const prefixLen = 33;
    const cipher = referenceEncryptCloudMedia(plain, prefixLen, "DEVICE-0");
    const out = decryptCloudMedia(cipher, prefixLen, "DEVICE-0");
    expect(out).toHaveLength(cipher.length - 1);
    expect(out.subarray(prefixLen - 1).equals(plain.subarray(prefixLen - 1))).toBe(true);
    // The prefix really was scrambled: the cipher's prefix differs from the plaintext's.
    expect(cipher.subarray(1, prefixLen).equals(plain.subarray(0, prefixLen - 1))).toBe(false);
    expect(out.subarray(0, prefixLen - 1).equals(plain.subarray(0, prefixLen - 1))).toBe(true);
  });

  it("does not mutate the input buffer", () => {
    const cipher = referenceEncryptCloudMedia(jpegLike(64), 9, "abc");
    const copy = Buffer.from(cipher);
    decryptCloudMedia(cipher, 9, "abc");
    expect(cipher.equals(copy)).toBe(true);
  });

  it("returns the very same buffer (plaintext passthrough) when prefixLen <= 0 or the key is empty", () => {
    const plain = jpegLike(64);
    expect(decryptCloudMedia(plain, 0, "abc")).toBe(plain);
    expect(decryptCloudMedia(plain, -7, "abc")).toBe(plain);
    expect(decryptCloudMedia(plain, 65, "")).toBe(plain);
  });

  it("returns the very same buffer when the key is shorter than 3 bytes", () => {
    const plain = jpegLike(64);
    expect(decryptCloudMedia(plain, 65, "a")).toBe(plain);
    expect(decryptCloudMedia(plain, 65, "ab")).toBe(plain);
  });

  it("returns the very same buffer for an empty input", () => {
    const empty = Buffer.alloc(0);
    expect(decryptCloudMedia(empty, 65, "abc")).toBe(empty);
  });

  it("returns the very same buffer (unencrypted plaintext) when byte 0 is not key[2]", () => {
    const plain = jpegLike(64); // starts with ff d8 ff
    expect(decryptCloudMedia(plain, 65, "DEV")).toBe(plain);
    // Even when the marker matches, a non-1+4N prefixLen is rejected rather than mis-decoded.
    expect(() => decryptCloudMedia(Buffer.concat([Buffer.from([0x56]), plain]), 60, "DEV")).toThrow(
      "invalid encrypted media header",
    );
  });

  it("throws 'invalid encrypted media header' for a malformed header", () => {
    const key = "DEV"; // marker 'V' (0x56)
    const marker = Buffer.from([0x56]);
    // prefixLen < 5
    expect(() => decryptCloudMedia(Buffer.concat([marker, Buffer.alloc(8)]), 1, key)).toThrow("invalid encrypted media header");
    expect(() => decryptCloudMedia(Buffer.concat([marker, Buffer.alloc(8)]), 4, key)).toThrow("invalid encrypted media header");
    // (prefixLen - 1) % 4 !== 0
    for (const bad of [6, 7, 8, 10, 11, 12, 100]) {
      expect(() => decryptCloudMedia(Buffer.concat([marker, Buffer.alloc(256)]), bad, key)).toThrow(
        "invalid encrypted media header",
      );
    }
    // buffer shorter than the declared prefix
    expect(() => decryptCloudMedia(Buffer.concat([marker, Buffer.alloc(8)]), 13, key)).toThrow(
      "invalid encrypted media header",
    );
    expect(() => decryptCloudMedia(marker, 5, key)).toThrow("invalid encrypted media header");
  });

  it("accepts a buffer exactly as long as the prefix (no verbatim remainder)", () => {
    const plain = jpegLike(8);
    const cipher = referenceEncryptCloudMedia(plain, 9, "abc");
    expect(decryptCloudMedia(cipher, 9, "abc").equals(plain)).toBe(true);
  });
});

// =======================================================================================
// commands.ts
// =======================================================================================

const PHONE = "13800000000";

const ALL_COMMANDS: ReadonlyArray<readonly [CameraCommand, string]> = [
  [{ type: "ptz", direction: "UP" }, `UYTKZ,UP,${PHONE}`],
  [{ type: "ptz", direction: "DOWN" }, `UYTKZ,DOWN,${PHONE}`],
  [{ type: "ptz", direction: "LEFT" }, `UYTKZ,LEFT,${PHONE}`],
  [{ type: "ptz", direction: "RIGHT" }, `UYTKZ,RIGHT,${PHONE}`],
  [{ type: "ptz_track", mode: 0 }, "PTZ_TRACK,0"],
  [{ type: "ptz_track", mode: 1 }, "PTZ_TRACK,1"],
  [{ type: "ptz_track", mode: 2 }, "PTZ_TRACK,2"],
  [{ type: "night_vision", forceIr: false }, "FORCE_RGB,0"],
  [{ type: "night_vision", forceIr: true }, "FORCE_RGB,1"],
  [{ type: "cry_sensitivity", level: 0 }, "CRY_DETECT_SENSE,0"],
  [{ type: "cry_sensitivity", level: 1 }, "CRY_DETECT_SENSE,1"],
  [{ type: "cry_sensitivity", level: 2 }, "CRY_DETECT_SENSE,2"],
  [{ type: "sleep_tracking", enabled: true }, "SLEEP_TRACKING,1"],
  [{ type: "sleep_tracking", enabled: false }, "SLEEP_TRACKING,0"],
  [{ type: "flip", axis: "horizontal", enabled: true }, "UISPC,3,1"],
  [{ type: "flip", axis: "horizontal", enabled: false }, "UISPC,3,0"],
  [{ type: "flip", axis: "vertical", enabled: true }, "UISPC,4,1"],
  [{ type: "flip", axis: "vertical", enabled: false }, "UISPC,4,0"],
  [{ type: "watermark", disabled: true }, "DISABLE_LOGO_DISP,1"],
  [{ type: "watermark", disabled: false }, "DISABLE_LOGO_DISP,0"],
  [{ type: "led", enabled: true }, "SET_LED,1"],
  [{ type: "led", enabled: false }, "SET_LED,0"],
];

describe("buildCommandMessage", () => {
  it.each(ALL_COMMANDS)("%j -> %s", (cmd, expected) => {
    expect(buildCommandMessage(cmd, PHONE)).toBe(expected);
  });

  it("covers every CameraCommand variant", () => {
    const types = new Set(ALL_COMMANDS.map(([cmd]) => cmd.type));
    expect([...types].sort()).toEqual(["cry_sensitivity", "flip", "led", "night_vision", "ptz", "ptz_track", "sleep_tracking", "watermark"]);
  });

  it("only the ptz command embeds the phone", () => {
    for (const [cmd, msg] of ALL_COMMANDS) {
      expect(msg.includes(PHONE)).toBe(cmd.type === "ptz");
    }
  });
});

describe("buildXp2pCmdPayload", () => {
  const DEVICE = "DEV-TENCENT";

  it("defaults to channel 0 and always appends ,phone (StreamUtils.getCmd)", () => {
    expect(buildXp2pCmdPayload({ type: "night_vision", forceIr: true }, PHONE, DEVICE)).toBe(
      `action=user_define&channel=0&cmd=${encryptDeviceCommand("FORCE_RGB,1", DEVICE)},${PHONE}`,
    );
    expect(DEFAULT_CHANNEL).toBe(0);
  });

  it("encrypts the sendMsg with the device id, never forwarding it in plaintext", () => {
    const payload = buildXp2pCmdPayload({ type: "night_vision", forceIr: true }, PHONE, DEVICE);
    expect(payload).not.toContain("FORCE_RGB,1");
    expect(payload.startsWith(`action=user_define&channel=0&cmd=`)).toBe(true);
    expect(payload.endsWith(`,${PHONE}`)).toBe(true);
    expect(payload).toContain(encryptDeviceCommand("FORCE_RGB,1", DEVICE));
  });

  it("uses the given channel", () => {
    expect(buildXp2pCmdPayload({ type: "cry_sensitivity", level: 2 }, PHONE, DEVICE, 2)).toBe(
      `action=user_define&channel=2&cmd=${encryptDeviceCommand("CRY_DETECT_SENSE,2", DEVICE)},${PHONE}`,
    );
  });

  it("matches Cmd.java:240 literally, so ptz carries the phone inside and after the ciphertext", () => {
    const raw = `UYTKZ,LEFT,${PHONE}`;
    expect(buildXp2pCmdPayload({ type: "ptz", direction: "LEFT" }, PHONE, DEVICE)).toBe(
      `action=user_define&channel=0&cmd=${encryptDeviceCommand(raw, DEVICE)},${PHONE}`,
    );
  });

  it.each(ALL_COMMANDS)("wraps %j exactly like getCmd(channel, encrypt(sendMsg, deviceId), phone)", (cmd) => {
    for (const channel of [undefined, 0, 1, 2]) {
      const payload = buildXp2pCmdPayload(cmd, PHONE, DEVICE, channel);
      const ch = channel ?? 0;
      const raw = buildCommandMessage(cmd, PHONE);
      expect(payload).toBe(
        `action=user_define&channel=${ch}&cmd=${encryptDeviceCommand(raw, DEVICE)},${PHONE}`,
      );
      expect(payload.endsWith(`,${PHONE}`)).toBe(true);
      expect(payload.split("cmd=")).toHaveLength(2);
    }
  });

  it("is pure printable ASCII / URL-safe enough to be used verbatim after the URL prefix", () => {
    const payload = buildXp2pCmdPayload({ type: "ptz", direction: "UP" }, "13800000000", DEVICE, 0);
    expect(/^[\x21-\x7e]+$/.test(payload)).toBe(true);
  });
});

describe("buildXp2pLiveUrl", () => {
  it("defaults to quality super2k on channel 0 (StreamUtils.getStream)", () => {
    expect(buildXp2pLiveUrl("DEVICE-ID-123")).toBe("ipc.flv?action=live&channel=0&quality=super2k&user_args=DEVICE-ID-123");
    expect(DEFAULT_QUALITY).toBe("super2k");
  });

  it.each(["super2k", "super3k", "super4k", "high", "standard"] as const)("supports quality %s", (quality) => {
    expect(buildXp2pLiveUrl("DEV", quality, 1)).toBe(`ipc.flv?action=live&channel=1&quality=${quality}&user_args=DEV`);
  });

  it("passes channel and deviceId through verbatim (no encoding, like getStream)", () => {
    expect(buildXp2pLiveUrl("a/b c", "high", 3)).toBe("ipc.flv?action=live&channel=3&quality=high&user_args=a/b c");
  });
});
