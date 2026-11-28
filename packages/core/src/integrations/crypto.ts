import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Cifrado de secretos en reposo (tokens de integraciones) con AES-256-GCM.
 *
 * Formato del blob (versionado, para poder rotar el algoritmo sin romper lo guardado):
 *   byte 0     versión (2)
 *   bytes 1-12 nonce aleatorio (nunca se repite con la misma clave)
 *   bytes 13-28 etiqueta de autenticación (16 bytes)
 *   resto      texto cifrado
 *
 * El texto cifrado queda ligado a un `aad` (datos autenticados adicionales: el id del negocio), así que un blob
 * copiado a la fila de otro negocio no se descifra.
 *
 * Nunca se escribe el texto plano ni la clave en logs ni en mensajes de error.
 */
const VERSION = 2;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const HEADER_LEN = 1 + NONCE_LEN + TAG_LEN;

export class SecretCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretCryptoError";
  }
}

/** La clave llega en base64 (32 bytes, p. ej. `openssl rand -base64 32`) o ya como Buffer. */
export function parseKey(key: string | Buffer): Buffer {
  const buf = typeof key === "string" ? Buffer.from(key.trim(), "base64") : key;
  if (buf.length !== KEY_LEN) {
    throw new SecretCryptoError("La clave de cifrado debe tener 32 bytes (en base64)");
  }
  return buf;
}

export function encryptSecret(plain: string, key: string | Buffer, aad: string): Buffer {
  const k = parseKey(key);
  const nonce = randomBytes(NONCE_LEN);
  const cipher = createCipheriv("aes-256-gcm", k, nonce, { authTagLength: TAG_LEN });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), nonce, cipher.getAuthTag(), body]);
}

/**
 * Descifra un blob de `encryptSecret`. Cualquier falla (clave equivocada, `aad` distinto, blob alterado o
 * truncado, versión desconocida) lanza el mismo error genérico: no se distingue la causa.
 */
export function decryptSecret(blob: Buffer, key: string | Buffer, aad: string): string {
  const k = parseKey(key);
  const fail = () => new SecretCryptoError("No se pudo descifrar el secreto");
  if (!Buffer.isBuffer(blob) || blob.length < HEADER_LEN || blob[0] !== VERSION) throw fail();
  try {
    const nonce = blob.subarray(1, 1 + NONCE_LEN);
    const tag = blob.subarray(1 + NONCE_LEN, HEADER_LEN);
    const decipher = createDecipheriv("aes-256-gcm", k, nonce, { authTagLength: TAG_LEN });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(blob.subarray(HEADER_LEN)), decipher.final()]).toString("utf8");
  } catch {
    throw fail();
  }
}
