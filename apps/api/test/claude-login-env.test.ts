import { afterEach, describe, expect, it, vi } from "vitest";

// `claude auth status` debe ver el mismo entorno que el Agent SDK (sin claves de API): si la clave
// del .env le llega, Claude Code puede informar esa clave (authMethod "api_key") y la API no arranca
// aunque haya una sesión de claude.ai.

const calls: { file: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
vi.mock("node:child_process", () => ({
  execFile: (file: string, args: string[], opts: { env?: NodeJS.ProcessEnv }, cb: (e: null, r: { stdout: string }) => void) => {
    calls.push({ file, args, env: opts.env });
    cb(null, { stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" }) });
  },
}));

afterEach(() => {
  calls.length = 0;
  vi.unstubAllEnvs();
});

describe("comprobación de la sesión de Claude Code", () => {
  it("ejecuta claude auth status sin las claves de API del entorno", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-del-env");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "token-del-env");
    vi.stubEnv("HOME", "/home/dev");
    const { assertClaudeLogin } = await import("../src/llm/claude-login.js");
    await expect(assertClaudeLogin()).resolves.toEqual({ subscriptionType: "pro" });
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe("claude");
    expect(calls[0].args).toEqual(["auth", "status"]);
    expect(calls[0].env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(calls[0].env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(calls[0].env?.HOME).toBe("/home/dev");
  });
});
