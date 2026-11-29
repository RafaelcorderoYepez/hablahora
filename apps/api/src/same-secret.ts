import { createHash, timingSafeEqual } from "node:crypto";

/** Compara dos secretos en tiempo constante (se comparan sus huellas, así no depende del largo). */
export const sameSecret = (a: string, b: string): boolean =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
