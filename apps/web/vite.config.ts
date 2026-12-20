import tailwindcss from "@tailwindcss/vite";
import { defaultClientConditions, defineConfig } from "vite";

// Sitio público (landing). Estático: no habla con la API; solo carga el botón del chat desde chat.hablahora.cl.
export default defineConfig({
  plugins: [tailwindcss()],
  // los paquetes del monorepo se usan desde su código fuente
  resolve: { conditions: ["@hablahora/source", ...defaultClientConditions] },
  server: { port: 5175, strictPort: true },
  build: { outDir: "dist", sourcemap: false },
});
