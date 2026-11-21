import fs from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const root = import.meta.dirname;

// pdf.js looks CMaps and standard fonts up at runtime, one file per name, so
// they cannot go through Vite's asset pipeline (which hashes file names).
// Serve them from node_modules in dev and copy them beside the build, under
// the /pdfjs/ prefix the reader points pdf.js at.
function pdfjsData(): Plugin {
  const from = path.resolve(root, "node_modules/pdfjs-dist");
  const dirs = ["cmaps", "standard_fonts"];
  const request = /^\/pdfjs\/(cmaps|standard_fonts)\/([^/?#]+)$/;
  let outDir = "";
  return {
    name: "pdfjs-data",
    configResolved(config) {
      outDir = path.resolve(root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const match = req.url && request.exec(req.url);
        if (!match) return next();
        fs.readFile(path.join(from, match[1], path.basename(match[2])), (err, data) => {
          if (err) return next();
          res.setHeader("Content-Type", "application/octet-stream");
          res.end(data);
        });
      });
    },
    closeBundle() {
      for (const dir of dirs) {
        fs.cpSync(path.join(from, dir), path.join(outDir, "pdfjs", dir), { recursive: true });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), pdfjsData()],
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
