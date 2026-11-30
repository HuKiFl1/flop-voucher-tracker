import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL(".", import.meta.url));

// The built page loads only its own bundle and talks only to its own server (/api/*).
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:",
  "font-src 'self'", "connect-src 'self'", "frame-src 'none'", "object-src 'none'", "base-uri 'self'", "form-action 'none'",
].join("; ");

export default defineConfig({
  root: web,
  base: "./",
  plugins: [react(), {
    name: "csp", apply: "build",
    transformIndexHtml: (html: string) => html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />\n    <meta name="referrer" content="no-referrer" />`),
  }],
  resolve: { alias: { "@arc": `${web}src/components/arc` } },
  server: { host: "127.0.0.1", port: 5178, proxy: { "/api": "http://127.0.0.1:8787" } },
  build: { outDir: `${web}dist`, emptyOutDir: true, sourcemap: false, chunkSizeWarningLimit: 900 },
});
