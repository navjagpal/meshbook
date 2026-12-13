import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extDir = path.join(rootDir, "extension");
const distDir = path.join(rootDir, "dist");
const wasmBuildDir = path.join(rootDir, "build", "wasm");

fs.mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: {
    sw: path.join(extDir, "src", "background", "sw.ts"),
    offscreen: path.join(extDir, "src", "offscreen", "offscreen.ts"),
    popup: path.join(extDir, "src", "popup", "popup.ts"),
  },
  outdir: distDir,
  bundle: true,
  format: "esm",
  target: ["chrome116"],
  sourcemap: false,
  logLevel: "info",
});

// Copy static extension assets
const staticCopies = [
  [path.join(extDir, "manifest.json"), path.join(distDir, "manifest.json")],
  [
    path.join(extDir, "src", "offscreen", "offscreen.html"),
    path.join(distDir, "offscreen.html"),
  ],
  [
    path.join(extDir, "src", "popup", "popup.html"),
    path.join(distDir, "popup.html"),
  ],
  [
    path.join(extDir, "src", "popup", "popup.css"),
    path.join(distDir, "popup.css"),
  ],
];

for (const [src, dst] of staticCopies) {
  fs.copyFileSync(src, dst);
}

// Copy icons
const iconsSrc = path.join(extDir, "icons");
const iconsDst = path.join(distDir, "icons");
if (fs.existsSync(iconsSrc)) {
  fs.mkdirSync(iconsDst, { recursive: true });
  for (const file of fs.readdirSync(iconsSrc)) {
    if (file.endsWith(".png")) {
      fs.copyFileSync(path.join(iconsSrc, file), path.join(iconsDst, file));
    }
  }
}

// Copy compiled WASM + matching Go wasm_exec.js if built
for (const wasmAsset of ["tailscale.wasm", "wasm_exec.js"]) {
  const src = path.join(wasmBuildDir, wasmAsset);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(distDir, wasmAsset));
  } else {
    console.warn(`Warning: ${src} not found. Run "npm run build:wasm" first.`);
  }
}

console.log(`Extension built -> ${distDir}`);
