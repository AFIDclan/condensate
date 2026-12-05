// The phone app's page (mobile.html), built into the Android project's assets:
//   npm run build:mobile, then build android/ with Gradle.
// `npx vite --config vite.mobile.config.ts` serves it in a desktop browser, proxying the server.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const server = "https://oort-cloud.tail4b4a9d.ts.net";

export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    outDir: "../android/app/src/main/assets/www",
    emptyOutDir: true,
    rollupOptions: { input: "mobile.html" },
  },
  server: {
    port: 1430,
    proxy: { "/__server": { target: server, changeOrigin: true, ws: true, rewrite: (p) => p.replace(/^\/__server/, "") } },
  },
});
