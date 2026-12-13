import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wasmDir = path.join(rootDir, "wasm");
const outDir = path.join(rootDir, "build", "wasm");

fs.mkdirSync(outDir, { recursive: true });

function hasCmd(cmd) {
  const res = spawnSync(cmd, ["version"], { stdio: "ignore" });
  return res.status === 0;
}

if (hasCmd("go") && process.env.FORCE_DOCKER !== "1") {
  console.log("Building tailscale.wasm using local Go toolchain...");
  const build = spawnSync(
    "go",
    [
      "build",
      "-trimpath",
      "-ldflags=-s -w",
      "-o",
      path.join(outDir, "tailscale.wasm"),
      "./cmd/meshbook-wasm",
    ],
    {
      cwd: wasmDir,
      env: { ...process.env, GOOS: "js", GOARCH: "wasm" },
      stdio: "inherit",
    }
  );
  if (build.status !== 0) {
    process.exit(build.status ?? 1);
  }

  const goroot = spawnSync("go", ["env", "GOROOT"], {
    encoding: "utf8",
  }).stdout.trim();
  const candidates = [
    path.join(goroot, "lib", "wasm", "wasm_exec.js"),
    path.join(goroot, "misc", "wasm", "wasm_exec.js"),
  ];
  const wasmExec = candidates.find((p) => fs.existsSync(p));
  if (!wasmExec) {
    console.error("Could not find wasm_exec.js in GOROOT:", goroot);
    process.exit(1);
  }
  fs.copyFileSync(wasmExec, path.join(outDir, "wasm_exec.js"));
} else {
  console.log("Building tailscale.wasm via Docker (golang:latest)...");
  const image = process.env.GO_DOCKER_IMAGE || "golang:latest";
  const docker = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${wasmDir}:/src`,
      "-v",
      `${outDir}:/out`,
      "-v",
      "tailscale-wasm-gomod:/go/pkg/mod",
      "-w",
      "/src",
      image,
      "sh",
      "-c",
      'GOOS=js GOARCH=wasm go build -trimpath -ldflags="-s -w" -o /out/tailscale.wasm ./cmd/meshbook-wasm && (cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" /out/wasm_exec.js 2>/dev/null || cp "$(go env GOROOT)/misc/wasm/wasm_exec.js" /out/wasm_exec.js)',
    ],
    { stdio: "inherit" }
  );
  if (docker.status !== 0) {
    process.exit(docker.status ?? 1);
  }
}

const stat = fs.statSync(path.join(outDir, "tailscale.wasm"));
console.log(
  `Built ${path.join(outDir, "tailscale.wasm")} (${(
    stat.size /
    (1024 * 1024)
  ).toFixed(2)} MB)`
);
