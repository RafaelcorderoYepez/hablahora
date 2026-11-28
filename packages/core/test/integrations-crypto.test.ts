import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, SecretCryptoError } from "../src/integrations/crypto.js";

const key = () => randomBytes(32).toString("base64");

describe("cifrado de secretos (AES-256-GCM)", () => {
  it("cifra y descifra (ida y vuelta), también con tildes y emojis", () => {
    const k = key();
    for (const plain of ["1//0gRefreshToken-abc", "", "señal ñandú ✓ 🔒"]) {
      expect(decryptSecret(encryptSecret(plain, k), k)).toBe(plain);
    }
  });

  it("el blob va versionado, no contiene el texto plano y usa un nonce distinto cada vez", () => {
    const k = key();
    const a = encryptSecret("secreto-largo-de-prueba", k);
    const b = encryptSecret("secreto-largo-de-prueba", k);
    expect(a[0]).toBe(1);
    expect(a.includes(Buffer.from("secreto-largo-de-prueba"))).toBe(false);
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(1, 13).equals(b.subarray(1, 13))).toBe(false);
  });

  it("falla si el blob se altera (cada zona: versión, nonce, etiqueta, cuerpo) o se trunca", () => {
    const k = key();
    const blob = encryptSecret("token", k);
    for (const i of [0, 3, 14, blob.length - 1]) {
      const bad = Buffer.from(blob);
      bad[i] ^= 0x01;
      expect(() => decryptSecret(bad, k)).toThrow(SecretCryptoError);
    }
    expect(() => decryptSecret(blob.subarray(0, 20), k)).toThrow(SecretCryptoError);
    expect(() => decryptSecret(Buffer.alloc(0), k)).toThrow(SecretCryptoError);
  });

  it("falla con otra clave, con el mismo error genérico (no distingue la causa)", () => {
    const blob = encryptSecret("token", key());
    const messages = new Set<string>();
    for (const attempt of [() => decryptSecret(blob, key()), () => decryptSecret(Buffer.from("xx"), key())]) {
      try {
        attempt();
      } catch (e) {
        messages.add((e as Error).message);
      }
    }
    expect(messages.size).toBe(1);
  });

  it("rechaza una clave que no mida 32 bytes", () => {
    expect(() => encryptSecret("x", randomBytes(16).toString("base64"))).toThrow(/32 bytes/);
    expect(() => encryptSecret("x", "no-es-base64-valido!!")).toThrow(/32 bytes/);
    expect(() => decryptSecret(Buffer.alloc(40), randomBytes(31))).toThrow(/32 bytes/);
  });

  it("los errores no incluyen el secreto ni la clave", () => {
    const k = key();
    const blob = encryptSecret("super-secreto-123", k);
    blob[blob.length - 1] ^= 1;
    try {
      decryptSecret(blob, k);
    } catch (e) {
      expect(String(e)).not.toContain("super-secreto-123");
      expect(String(e)).not.toContain(k);
    }
  });
});
