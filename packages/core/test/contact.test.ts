import { describe, expect, it } from "vitest";
import { estimateCostUsd, normalizeEmail, normalizePhone } from "../src/index.js";

describe("normalizePhone", () => {
  it("EE.UU.: lleva a E.164 y asume +1 con 10 dígitos", () => {
    expect(normalizePhone("(305) 555-1234", "US")).toBe("+13055551234");
    expect(normalizePhone("305.555.1234", "US")).toBe("+13055551234");
    expect(normalizePhone("1 305 555 1234", "US")).toBe("+13055551234");
    expect(normalizePhone("+52 55 1234 5678", "US")).toBe("+525512345678");
  });

  it("Chile: asume +56 con 9 dígitos o con 56 adelante", () => {
    expect(normalizePhone("912345678", "CL")).toBe("+56912345678");
    expect(normalizePhone("9 1234 5678", "CL")).toBe("+56912345678");
    expect(normalizePhone("56 9 1234 5678", "CL")).toBe("+56912345678");
    expect(normalizePhone("+56 9 1234 5678", "CL")).toBe("+56912345678");
    expect(normalizePhone("22 123 4567", "CL")).toBe("+56221234567"); // fijo de Santiago
    // con "+" vale el de cualquier país
    expect(normalizePhone("+1 305 555 1234", "CL")).toBe("+13055551234");
    // 10 dígitos sin prefijo son de EE.UU., no de Chile
    expect(normalizePhone("3055551234", "CL")).toBeNull();
    expect(normalizePhone("912345678", "US")).toBeNull();
  });

  it("rechaza lo que no parece un teléfono", () => {
    for (const country of ["US", "CL"] as const) {
      expect(normalizePhone("123", country)).toBeNull();
      expect(normalizePhone("555-CALL-NOW", country)).toBeNull();
      expect(normalizePhone("+0 305 555 1234", country)).toBeNull();
    }
  });

  it("extranjeros con código de país: se aceptan en ambos países", () => {
    for (const country of ["US", "CL"] as const) {
      expect(normalizePhone("+34 612 345 678", country)).toBe("+34612345678");
      expect(normalizePhone("0034 612 345 678", country)).toBe("+34612345678");
      expect(normalizePhone("+54 9 11 2345 6789", country)).toBe("+5491123456789");
      expect(normalizePhone("+44 7911 123456", country)).toBe("+447911123456");
      expect(normalizePhone("+1 (305) 234-5678", country)).toBe("+13052345678");
    }
    // en forma internacional basta que sea posible (laxo a propósito: un rango nuevo no se rechaza)
    expect(normalizePhone("+34 123 456 789", "CL")).toBe("+34123456789");
  });

  it("sin código de país no se adivina otro país", () => {
    // Con el 34 delante, sin "+", no es un número chileno válido.
    expect(normalizePhone("34 612 345 678", "CL")).toBeNull();
    expect(normalizePhone("07911 123456", "CL")).toBeNull(); // británico nacional
    expect(normalizePhone("112345678", "CL")).toBeNull(); // 9 dígitos que no existen en Chile
    // Un estadounidense sin "+1" en un negocio chileno, y un chileno sin "+56" en uno de EE.UU.
    expect(normalizePhone("(305) 234-5678", "CL")).toBeNull();
    expect(normalizePhone("305 234 5678", "CL")).toBeNull();
    expect(normalizePhone("9 8765 4321", "US")).toBeNull();
    expect(normalizePhone("56 9 8765 4321", "US")).toBeNull();
    // EE.UU. nacional en un negocio de EE.UU.
    expect(normalizePhone("(305) 234-5678", "US")).toBe("+13052345678");
    expect(normalizePhone("1 (305) 234-5678", "US")).toBe("+13052345678");
    // Chileno con "+" en un negocio de EE.UU.
    expect(normalizePhone("+56 9 8765 4321", "US")).toBe("+56987654321");
    expect(normalizePhone("0056 9 8765 4321", "US")).toBe("+56987654321");
    expect(normalizePhone("9 8765 4321", "CL")).toBe("+56987654321");
    expect(normalizePhone("56 9 8765 4321", "CL")).toBe("+56987654321");
  });

  it("Chile estricto: sin \"+\" solo móviles (9…) y fijos de Santiago (2…); el resto pide el código", () => {
    // El español 612 345 678 sin "+34" es un fijo chileno válido (Punta Arenas), pero ya no se lee como chileno
    expect(normalizePhone("612 345 678", "CL")).toBeNull();
    expect(normalizePhone("41 234 5678", "CL")).toBeNull(); // fijo de Concepción, sin código
    expect(normalizePhone("+56 41 234 5678", "CL")).toBe("+56412345678"); // con código sí
    expect(normalizePhone("0056 61 234 5678", "CL")).toBe("+56612345678");
    expect(normalizePhone("22 123 4567", "CL")).toBe("+56221234567");
    expect(normalizePhone("612 345 678", "US")).toBeNull();
  });

  it("ambigüedad que queda: un número extranjero sin código con forma de móvil chileno se lee como chileno", () => {
    // un fijo español de 9 dígitos que empieza en 9 tiene la forma de un móvil chileno; solo el código lo distingue
    expect(normalizePhone("912 345 678", "CL")).toBe("+56912345678");
  });

  it("basura: sin letras, sin largos absurdos, sin lanzar", () => {
    for (const country of ["US", "CL"] as const) {
      expect(normalizePhone("", country)).toBeNull();
      expect(normalizePhone("+999 1", country)).toBeNull();
      expect(normalizePhone("tel:+34612345678", country)).toBeNull();
      expect(normalizePhone("+34 612 345 678 ext 5", country)).toBeNull();
      expect(normalizePhone("+" + "1".repeat(5000), country)).toBeNull();
      expect(normalizePhone("0".repeat(30), country)).toBeNull();
      expect(normalizePhone("++34612345678", country)).toBeNull();
    }
  });
});

describe("normalizeEmail", () => {
  it("recorta y pasa a minúsculas", () => {
    expect(normalizeEmail("  Rafa@Example.COM ")).toBe("rafa@example.com");
  });

  it("rechaza lo que no es un email", () => {
    expect(normalizeEmail("rafa@")).toBeNull();
    expect(normalizeEmail("rafa example.com")).toBeNull();
  });
});

describe("estimateCostUsd", () => {
  const usage = { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  it("usa el precio del modelo, incluida la caché", () => {
    expect(estimateCostUsd("claude-sonnet-5-5", usage)).toBe(3); // $2 + $1
    expect(
      estimateCostUsd("claude-sonnet-5-5", {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 1_000_000,
        cache_creation_input_tokens: 1_000_000,
      }),
    ).toBe(2.7); // $0.20 lectura + $2.50 escritura
  });

  it("devuelve null para un modelo sin precio", () => {
    expect(estimateCostUsd("fake", usage)).toBeNull();
  });
});
