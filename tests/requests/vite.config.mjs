import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({ plugins: [react()], define: { __APP_VERSION__: '"test"' }, build: { outDir: "out/request-client", rollupOptions: { input: "tests/requests/index.html" } } });
