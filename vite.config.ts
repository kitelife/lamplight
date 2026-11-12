import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = import.meta.dirname;

export default defineConfig({
  plugins: [react()],
  // es2020 syntax runs on the older WebKit of Intel Macs too (Safari 15);
  // runtime APIs missing there are polyfilled in src/polyfills.ts.
  build: { target: "es2020" },
  resolve: {
    alias: {
      "@": path.resolve(root, "src"),
      // Arc components import "motion/react"; framer-motion is the same library.
      "motion/react": path.resolve(root, "src/lib/motion-react.ts"),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    host: "127.0.0.1",
    watch: { ignored: ["**/.mygo/**", "**/build/**"] },
  },
});
