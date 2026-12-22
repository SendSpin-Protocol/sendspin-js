import { describe, it, expect } from "vitest";
import { SUITES } from "../../../src/core/noise/suites";

describe.each(["chacha", "aesgcm"] as const)("suite %s", (id) => {
  const s = SUITES[id];

  it("AEAD round-trips", () => {
    const key = new Uint8Array(32).fill(7);
    const ad = new Uint8Array([1, 2, 3]);
    const pt = new TextEncoder().encode("hello sendspin");
    const ct = s.aeadEncrypt(key, 0, ad, pt);
    expect(Array.from(s.aeadDecrypt(key, 0, ad, ct))).toEqual(Array.from(pt));
  });

  it("rejects a tampered ciphertext", () => {
    const key = new Uint8Array(32).fill(9);
    const ct = s.aeadEncrypt(key, 5, new Uint8Array(), new Uint8Array([1]));
    ct[0] ^= 0xff;
    expect(() => s.aeadDecrypt(key, 5, new Uint8Array(), ct)).toThrow();
  });

  it("x25519 agrees in both directions", () => {
    const a = s.generateKeypair();
    const b = s.generateKeypair();
    expect(Array.from(s.dh(a.privateKey, b.publicKey))).toEqual(
      Array.from(s.dh(b.privateKey, a.publicKey)),
    );
  });
});

import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { gcm } from "@noble/ciphers/aes.js";

describe("nonce endianness (interop)", () => {
  const key = new Uint8Array(32).fill(3);
  const pt = new Uint8Array([9, 9, 9]);
  const leNonce = new Uint8Array([0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
  const beNonce = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);

  it("chacha uses a little-endian counter nonce", () => {
    const our = SUITES.chacha.aeadEncrypt(key, 1, new Uint8Array(), pt);
    expect(Array.from(our)).toEqual(
      Array.from(chacha20poly1305(key, leNonce, new Uint8Array()).encrypt(pt)),
    );
    expect(Array.from(our)).not.toEqual(
      Array.from(chacha20poly1305(key, beNonce, new Uint8Array()).encrypt(pt)),
    );
  });

  it("aesgcm uses a big-endian counter nonce", () => {
    const our = SUITES.aesgcm.aeadEncrypt(key, 1, new Uint8Array(), pt);
    expect(Array.from(our)).toEqual(
      Array.from(gcm(key, beNonce, new Uint8Array()).encrypt(pt)),
    );
    expect(Array.from(our)).not.toEqual(
      Array.from(gcm(key, leNonce, new Uint8Array()).encrypt(pt)),
    );
  });
});

describe.each([
  ["chacha", chacha20poly1305, true],
  ["aesgcm", gcm, false],
] as const)("%s nonce matches the 64-bit counter encoding", (id, aead, le) => {
  const key = new Uint8Array(32).fill(5);
  const pt = new Uint8Array([1, 2, 3]);

  it.each([2 ** 32, 2 ** 53 - 1])("n = %d", (n) => {
    const nonce = new Uint8Array(12);
    new DataView(nonce.buffer).setBigUint64(4, BigInt(n), le);
    expect(
      Array.from(SUITES[id].aeadEncrypt(key, n, new Uint8Array(), pt)),
    ).toEqual(Array.from(aead(key, nonce, new Uint8Array()).encrypt(pt)));
  });
});
