import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { defaultClientConditions, defineConfig } from "vite";

// Sitio público (landing). Estático: no habla con la API; solo carga el botón del chat desde chat.hablahora.cl.
export default defineConfig({
  plugins: [tailwindcss()],
  // los paquetes del monorepo se usan desde su código fuente
  resolve: { conditions: ["@hablahora/source", ...defaultClientConditions] },
  server: { port: 5175, strictPort: true },
  // cuatro páginas, cada una un HTML (sin enrutador): inicio y privacidad, en español y en inglés (/en/)
  appType: "mpa",
  build: {
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL("index.html", import.meta.url)),
        privacidad: fileURLToPath(new URL("privacidad/index.html", import.meta.url)),
        en: fileURLToPath(new URL("en/index.html", import.meta.url)),
        privacy: fileURLToPath(new URL("en/privacy/index.html", import.meta.url)),
      },
    },
  },
});
