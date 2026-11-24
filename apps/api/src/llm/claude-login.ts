import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { withoutApiKeys } from "./subscription.js";

// Modo suscripción (solo desarrollo): antes de arrancar se comprueba que haya una sesión de
// Claude Code con una cuenta de claude.ai. Nunca se muestran el email ni la organización.

/** Ejecuta `claude auth status` y devuelve su salida (inyectable en los tests). */
export type ClaudeStatusExec = () => Promise<string>;

// Sin claves de API en el entorno, igual que el SDK (subscription.ts): si no, Claude Code puede
// informar la clave del entorno (authMethod "api_key") en vez de la sesión de claude.ai que el SDK
// va a usar de verdad.
const defaultExec: ClaudeStatusExec = async () => {
  const { stdout } = await promisify(execFile)("claude", ["auth", "status"], {
    timeout: 15_000,
    env: withoutApiKeys(process.env) as NodeJS.ProcessEnv,
  });
  return stdout;
};

export class ClaudeLoginError extends Error {}

const HOW_TO_LOGIN = "Inicia sesión con tu cuenta de claude.ai: ejecuta `claude` y usa /login (o `claude auth login`). Luego vuelve a arrancar la API.";

/** Exige `loggedIn: true` y `authMethod: "claude.ai"`; si no, explica qué hacer. */
export async function assertClaudeLogin(exec: ClaudeStatusExec = defaultExec): Promise<{ subscriptionType: string | null }> {
  let out: string;
  try {
    out = await exec();
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      throw new ClaudeLoginError(
        "LLM_PROVEEDOR=suscripcion necesita Claude Code instalado (no se encontró el comando `claude`). Instálalo (https://code.claude.com) e inicia sesión con tu cuenta de claude.ai.",
      );
    }
    // `claude auth status` sale con código distinto de 0 si no hay sesión: se lee su salida igual
    out = (err as { stdout?: string }).stdout ?? "";
    if (!out) throw new ClaudeLoginError(`No se pudo comprobar la sesión de Claude Code (claude auth status). ${HOW_TO_LOGIN}`);
  }
  let status: { loggedIn?: boolean; authMethod?: string; subscriptionType?: string };
  try {
    status = JSON.parse(out);
  } catch {
    throw new ClaudeLoginError(`No se pudo leer la salida de claude auth status. ${HOW_TO_LOGIN}`);
  }
  if (!status.loggedIn) throw new ClaudeLoginError(`No hay sesión de Claude Code. ${HOW_TO_LOGIN}`);
  if (status.authMethod !== "claude.ai") {
    throw new ClaudeLoginError(
      `Claude Code tiene sesión con otro método (${status.authMethod ?? "desconocido"}), no con una suscripción de claude.ai. ${HOW_TO_LOGIN}`,
    );
  }
  return { subscriptionType: status.subscriptionType ?? null };
}
