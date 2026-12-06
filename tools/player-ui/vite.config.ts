import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const publicDir = resolve(import.meta.dirname, "../../public");
const buildDir = resolve(publicDir, "build");
const revision = (file: string) =>
  createHash("sha256")
    .update(readFileSync(resolve(publicDir, file)))
    .digest("hex");

/**
 * The web application has multiple entry points, but offline support is deliberately
 * limited to the shared React shell and broadcaster controls. Legacy viewer/admin
 * modules and media are not precached.
 */
function shellFiles(): Set<string> {
  type Entry = {
    name?: string;
    isEntry?: boolean;
    file: string;
    imports?: string[];
    css?: string[];
    assets?: string[];
  };
  const manifest = JSON.parse(
    readFileSync(resolve(buildDir, ".vite/manifest.json"), "utf8"),
  ) as Record<string, Entry>;
  const roots = ["app", "broadcaster"].map((name) => {
    const root = Object.keys(manifest).find(
      (key) => manifest[key]?.isEntry && manifest[key]?.name === name,
    );
    if (!root) throw new Error(`${name} entry missing from Vite's build manifest`);
    return root;
  });

  const required = new Set<string>(["app.css"]);
  const visited = new Set<string>();
  const visit = (key: string): void => {
    if (visited.has(key)) return;
    visited.add(key);
    const entry = manifest[key];
    if (!entry) throw new Error(`Missing Vite manifest dependency: ${key}`);
    required.add(entry.file);
    for (const file of [...(entry.css || []), ...(entry.assets || [])]) required.add(file);
    for (const dependency of entry.imports || []) visit(dependency);
    // Dynamic imports (particularly video playback) are intentionally excluded.
  };
  for (const root of roots) visit(root);
  return required;
}

export default defineConfig({
  publicDir: false,
  define: {
    __STEEPLE_BUILD_COMMIT__: JSON.stringify(
      process.env.STEEPLE_BUILD_COMMIT || process.env.GITHUB_SHA || "development",
    ),
  },
  plugins: [
    VitePWA({
      strategies: "injectManifest",
      srcDir: "tools/player-ui",
      filename: "sw.js",
      injectRegister: false,
      registerType: "prompt",
      manifest: false,
      scope: "/",
      base: "/build/",
      injectManifest: {
        globPatterns: ["**/*.{js,css,svg,png,webp,woff2}"],
        additionalManifestEntries: [
          { url: "/operator-shell", revision: revision("broadcaster.html") },
          { url: "/app-shell", revision: revision("index.html") },
          { url: "/vendor/hls.min.js", revision: revision("vendor/hls.min.js") },
          { url: "/assets/early-play.js", revision: revision("assets/early-play.js") },
        ],
        manifestTransforms: [
          async (entries) => {
            const required = shellFiles();
            return {
              manifest: entries.flatMap((entry) => {
                const pathname = new URL(entry.url, "https://example.invalid").pathname;
                if (
                  pathname === "/operator-shell" ||
                  pathname === "/app-shell" ||
                  pathname === "/vendor/hls.min.js" ||
                  pathname === "/assets/early-play.js"
                )
                  return [entry];
                const filename = pathname.replace(/^\/build\//, "").replace(/^\//, "");
                // Workbox's Vite glob entries are relative to buildDir, but the Node
                // server serves them at /build/. Keep those paths explicit.
                return required.has(filename) ? [{ ...entry, url: `/build/${filename}` }] : [];
              }),
              warnings: [],
            };
          },
        ],
      },
    }),
  ],
  build: {
    manifest: true,
    outDir: buildDir,
    emptyOutDir: true,
    target: "es2022",
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        admin: resolve(import.meta.dirname, "entries/admin.ts"),
        broadcaster: resolve(import.meta.dirname, "entries/broadcaster.ts"),
        app: resolve(import.meta.dirname, "../../frontend/entries/app.tsx"),
        player: resolve(import.meta.dirname, "entries/player.ts"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: (asset) =>
          asset.name === "style.css" ? "app.css" : "assets/[name]-[hash][extname]",
      },
    },
  },
});
