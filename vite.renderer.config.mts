import path from "path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { posthogHiddenSourcemapsPlugin } from "./src/lib/posthog_sourcemaps";

const ReactCompilerConfig = {};

// https://vite.dev/config/
export default defineConfig({
  // Serve and package the locked npm distribution of Monaco for offline use.
  publicDir: path.resolve(__dirname, "node_modules/monaco-editor/min"),
  plugins: [
    react({
      babel: {
        plugins: [["babel-plugin-react-compiler", ReactCompilerConfig]],
      },
    }),
    tailwindcss(),
    ...posthogHiddenSourcemapsPlugin(),
  ],
  server: {
    watch: { ignored: ["**/vendor/**"] },
  },
  optimizeDeps: { entries: ["index.html"] },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
