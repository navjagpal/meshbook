import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wasmDir = path.join(rootDir, "wasm");

function hasGo() {
  return spawnSync("go", ["version"], { stdio: "ignore" }).status === 0;
}

if (hasGo() && process.env.FORCE_DOCKER !== "1") {
  const res = spawnSync("go", ["test", "-v", "./..."], {
    cwd: wasmDir,
    stdio: "inherit",
  });
  process.exit(res.status ?? 1);
}

const image = process.env.GO_DOCKER_IMAGE || "golang:latest";
const res = spawnSync(
  "docker",
  [
    "run",
    "--rm",
    "-v",
    `${wasmDir}:/src`,
    "-v",
    "tailscale-wasm-gomod:/go/pkg/mod",
    "-w",
    "/src",
    image,
    "go",
    "test",
    "-v",
    "./...",
  ],
  { stdio: "inherit" }
);
process.exit(res.status ?? 1);
