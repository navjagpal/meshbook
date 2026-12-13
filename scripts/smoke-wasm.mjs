// V8 smoke test: boots dist/tailscale.wasm via dist/wasm_exec.js in Node.js,
// invokes createTailscaleVPN(), injects a test IPv4 packet, and reads stats.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(rootDir, "dist");

const timeout = setTimeout(() => {
  console.error("SMOKE TEST TIMED OUT");
  process.exit(2);
}, 10_000);
timeout.unref();

vm.runInThisContext(fs.readFileSync(path.join(distDir, "wasm_exec.js"), "utf8"));
const go = new globalThis.Go();
const wasmBytes = fs.readFileSync(path.join(distDir, "tailscale.wasm"));
const { instance } = await WebAssembly.instantiate(wasmBytes, go.importObject);

go.run(instance).then(
  () => console.log("go.run exited"),
  (err) => console.error("go.run error:", err)
);

for (let i = 0; i < 100 && typeof globalThis.createTailscaleVPN !== "function"; i++) {
  await new Promise((r) => setTimeout(r, 20));
}
if (typeof globalThis.createTailscaleVPN !== "function") {
  throw new Error("createTailscaleVPN was not registered on globalThis");
}

console.log("Calling createTailscaleVPN...");
const handle = globalThis.createTailscaleVPN({
  hostname: "smoke-test",
  onPacketOut: () => {},
});

const samplePacket = new Uint8Array([
  0x45, 0x00, 0x00, 0x14, 0, 0, 0, 0, 64, 17, 0, 0,
  100, 64, 0, 1, 100, 64, 0, 2,
]);
const injected = handle.injectPacket(samplePacket);
const stats = JSON.parse(handle.getStats());

console.log("WASM smoke test passed:", {
  injected,
  stats,
  methods: Object.keys(handle),
});
process.exit(0);
