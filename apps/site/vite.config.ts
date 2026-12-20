import { defineConfig } from "vite";

export default defineConfig(({ mode }) => ({
  envDir: mode === "devnet" ? "./env/devnet" : ".",
  envPrefix: "VITE_",
  esbuild: { jsx: "automatic" },
  build: { sourcemap: false },
  plugins: [], // Task 6 adds the headers plugin
}));
