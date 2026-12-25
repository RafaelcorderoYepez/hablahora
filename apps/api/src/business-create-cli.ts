// Alta de un negocio nuevo desde la terminal (lo mismo que hace la consola de la plataforma).
//   npm run business:create -w @hablahora/api -- "Barbería Norte" duena@barberia.com "Marta" [--pais CL|US|VE] [--en] [--tz America/Santiago] [--slug barberia-norte] [--plantilla barberia]
import { Country } from "@hablahora/contracts";
import { LogEmailSender, organizationLocale, platform } from "@hablahora/core";
import pg from "pg";
import { createAuth } from "./auth.js";
import { createBusiness } from "./business-create.js";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v == null) throw new Error(`Falta la variable de entorno ${name}`);
  return v;
}

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
};
const en = args.includes("--en");
if (en) args.splice(args.indexOf("--en"), 1);
const timezone = flag("--tz");
const slug = flag("--slug");
const templateArg = flag("--plantilla");
const countryArg = flag("--pais");
const country = countryArg ? Country.safeParse(countryArg.toUpperCase()) : undefined;
const [name, email, ownerName] = args;
const db = new pg.Pool({ connectionString: env("DATABASE_URL") });
// solo rubros activos; si falta o no existe, el uso lista los que hay
const activeTypes = await platform.listBusinessTypes(db, { activeOnly: true });
const businessType = templateArg ? activeTypes.find((t) => t.key === templateArg) : undefined;
if (!name || !email || !ownerName || (templateArg && !businessType) || (country && !country.success)) {
  console.error(
    `Uso: npm run business:create -w @hablahora/api -- "<negocio>" <email del dueño> "<nombre del dueño>" [--pais CL|US|VE] [--en] [--tz <zona>] [--slug <enlace>] [--plantilla ${activeTypes.map((t) => t.key).join("|")}]`,
  );
  await db.end();
  process.exit(1);
}

const consoleURL = env("CONSOLE_URL", "http://localhost:5174");
const { auth, pool: authDb } = createAuth({
  databaseUrl: env("AUTH_DATABASE_URL"),
  baseURL: env("BETTER_AUTH_URL", "http://localhost:3000"),
  secret: env("BETTER_AUTH_SECRET"),
  trustedOrigins: [],
  consoleURL,
  email: new LogEmailSender(),
  organizationLocale: (orgId) => organizationLocale(db, orgId),
});
try {
  const created = await createBusiness(
    { auth, authDb, db, consoleURL },
    { name, owner: { email, name: ownerName }, country: country?.data, locale: en ? "en" : undefined, timezone, slug, businessTypeId: businessType?.id },
  );
  console.info(`Negocio creado: ${name}`);
  console.info(`  chat: /api/chat/${created.slug} (se activa al configurarlo)`);
  console.info(
    created.existingOwner
      ? `  ${email} ya tenía cuenta: entra a la consola con su contraseña`
      : `  ${email} recibió el correo para crear su contraseña (arriba, en el log)`,
  );
} finally {
  await authDb.end();
  await db.end();
}
