import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, SecretCryptoError } from "../src/integrations/crypto.js";

const key = () => randomBytes(32).toString("base64");
const AAD = "tenant-1";

describe("cifrado de secretos (AES-256-GCM)", () => {
  it("cifra y descifra (ida y vuelta), también con tildes y emojis", () => {
    const k = key();
    for (const plain of ["1//0gRefreshToken-abc", "", "señal ñandú ✓ 🔒"]) {
      expect(decryptSecret(encryptSecret(plain, k, AAD), k, AAD)).toBe(plain);
    }
  });

  it("el blob va versionado, no contiene el texto plano y usa un nonce distinto cada vez", () => {
    const k = key();
    const a = encryptSecret("secreto-largo-de-prueba", k, AAD);
    const b = encryptSecret("secreto-largo-de-prueba", k, AAD);
    expect(a[0]).toBe(2);
    expect(a.includes(Buffer.from("secreto-largo-de-prueba"))).toBe(false);
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(1, 13).equals(b.subarray(1, 13))).toBe(false);
  });

  it("falla si el blob se altera (cada zona: versión, nonce, etiqueta, cuerpo) o se trunca", () => {
    const k = key();
    const blob = encryptSecret("token", k, AAD);
    for (const i of [0, 3, 14, blob.length - 1]) {
      const bad = Buffer.from(blob);
      bad[i] ^= 0x01;
      expect(() => decryptSecret(bad, k, AAD)).toThrow(SecretCryptoError);
    }
    expect(() => decryptSecret(blob.subarray(0, 20), k, AAD)).toThrow(SecretCryptoError);
    expect(() => decryptSecret(Buffer.alloc(0), k, AAD)).toThrow(SecretCryptoError);
  });

  it("falla con otra clave, con el mismo error genérico (no distingue la causa)", () => {
    const blob = encryptSecret("token", key(), AAD);
    const messages = new Set<string>();
    for (const attempt of [() => decryptSecret(blob, key(), AAD), () => decryptSecret(Buffer.from("xx"), key(), AAD)]) {
      try {
        attempt();
      } catch (e) {
        messages.add((e as Error).message);
      }
    }
    expect(messages.size).toBe(1);
  });

  it("rechaza una clave que no mida 32 bytes", () => {
    expect(() => encryptSecret("x", randomBytes(16).toString("base64"), AAD)).toThrow(/32 bytes/);
    expect(() => encryptSecret("x", "no-es-base64-valido!!", AAD)).toThrow(/32 bytes/);
    expect(() => decryptSecret(Buffer.alloc(40), randomBytes(31), AAD)).toThrow(/32 bytes/);
  });

  it("el blob queda ligado a su aad: copiado a otro negocio no se descifra", () => {
    const k = key();
    const blob = encryptSecret("token", k, "tenant-1");
    expect(decryptSecret(blob, k, "tenant-1")).toBe("token");
    expect(() => decryptSecret(blob, k, "tenant-2")).toThrow(SecretCryptoError);
    expect(() => decryptSecret(blob, k, "")).toThrow(SecretCryptoError);
  });

  it("no acepta blobs de la versión 1 (sin aad)", () => {
    const k = key();
    const blob = Buffer.from(encryptSecret("token", k, AAD));
    blob[0] = 1;
    expect(() => decryptSecret(blob, k, AAD)).toThrow(SecretCryptoError);
  });

  it("los errores no incluyen el secreto ni la clave", () => {
    const k = key();
    const blob = encryptSecret("super-secreto-123", k, AAD);
    blob[blob.length - 1] ^= 1;
    try {
      decryptSecret(blob, k, AAD);
    } catch (e) {
      expect(String(e)).not.toContain("super-secreto-123");
      expect(String(e)).not.toContain(k);
    }
  });
});
