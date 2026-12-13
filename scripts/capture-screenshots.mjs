// Captures crisp 2x retina screenshots of the real MeshBook popup UI (Peers,
// Settings, Diagnostics) using local headless Chrome against dist/popup.html
// with a realistic mock chrome.runtime/storage shim (zero personal data).

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(rootDir, "dist");
const outDir = path.join(rootDir, "docs", "screenshots");
fs.mkdirSync(outDir, { recursive: true });

const chromeCandidates = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

const chromeBin = chromeCandidates.find((p) => fs.existsSync(p));
if (!chromeBin) {
  console.error("Chrome/Chromium binary not found. Set CHROME_PATH.");
  process.exit(1);
}

const MOCK_STATUS = {
  isChromeOS: true,
  vpnConfigId: "MeshBook",
  vpnConfigName: "MeshBook",
  vpnState: "connected",
  ipnState: "Running",
  wasmLoaded: true,
  browseToURL: null,
  netMap: {
    domain: "tailnet-demo.ts.net",
    self: {
      name: "chromebook-mesh.tailnet-demo.ts.net.",
      addresses: ["100.64.0.12"],
      machineKey: "mkey:demo",
      nodeKey: "nodekey:self",
      machineStatus: "MachineAuthorized",
    },
    peers: [
      {
        name: "homelab.tailnet-demo.ts.net.",
        addresses: ["100.64.0.21"],
        machineKey: "mkey:1",
        nodeKey: "nodekey:homelab",
        online: true,
        os: "linux",
        tailscaleSSHEnabled: true,
        primaryRoutes: ["192.168.10.0/24"],
      },
      {
        name: "nas.tailnet-demo.ts.net.",
        addresses: ["100.64.0.34"],
        machineKey: "mkey:2",
        nodeKey: "nodekey:nas",
        online: true,
        os: "linux",
        tailscaleSSHEnabled: true,
      },
      {
        name: "devbox.tailnet-demo.ts.net.",
        addresses: ["100.64.0.48"],
        machineKey: "mkey:3",
        nodeKey: "nodekey:devbox",
        online: true,
        os: "macOS",
        tailscaleSSHEnabled: false,
      },
      {
        name: "workshop-pi.tailnet-demo.ts.net.",
        addresses: ["100.64.0.55"],
        machineKey: "mkey:4",
        nodeKey: "nodekey:pi",
        online: false,
        os: "linux",
        tailscaleSSHEnabled: true,
      },
    ],
    lockedOut: false,
  },
  vpnParams: {
    address: "100.64.0.12/32",
    mtu: "1280",
    inclusionList: ["100.64.0.0/10", "192.168.10.0/24"],
    exclusionList: ["127.0.0.1/32"],
    dnsServers: ["100.100.100.100"],
    domainSearch: ["tailnet-demo.ts.net"],
    reconnect: "true",
  },
  stats: {
    rxPackets: 4218,
    rxBytes: 1843200,
    txPackets: 4892,
    txBytes: 12943360,
    droppedRx: 0,
    interceptedDns: 84,
  },
  lastError: null,
  logs: [
    "[14:21:02] Starting Tailscale WASM node (https://controlplane.tailscale.com)...",
    "[14:21:03] Tailscale WASM runtime ready.",
    "[14:21:04] magicsock: home is now derp-1 (nyc) [24ms]",
    "[14:21:04] derphttp.Client.Connect: connecting websocket to https://derp1.tailscale.com/derp",
    "[14:21:04] magicsock: derp-1 connected; connGen=1",
    "[14:21:04] Tailscale IPN state -> Running",
    "[14:21:05] ChromeOS vpnProvider event: message=connected id=MeshBook",
    "[14:21:05] ChromeOS VPN tunnel connected (100.64.0.12/32).",
    "[14:21:08] wg: [homelab] - Received handshake response (hybrid)",
  ],
  settings: {
    controlURL: "https://controlplane.tailscale.com",
    hostname: "chromebook-mesh",
    authKey: "",
    ephemeral: false,
    enableMagicDNS: true,
    acceptSubnetRoutes: true,
    dohURL: "https://1.1.1.1/dns-query",
    vpnConfigName: "MeshBook",
  },
};

function makeHarnessHtml(mode) {
  const rawHtml = fs.readFileSync(path.join(distDir, "popup.html"), "utf8");
  const mockScript = `<script>
    window.chrome = {
      storage: {
        local: {
          get: async () => ({
            ts_wasm_peer_ports_v1: {
              "nodekey:homelab": { scheme: "http", port: "8080" }
            }
          }),
          set: async () => {}
        }
      },
      tabs: { create: async () => {} },
      permissions: { contains: async () => true, request: async () => true },
      runtime: {
        sendMessage: async () => ({ ok: true, data: ${JSON.stringify(MOCK_STATUS)} })
      }
    };
    window.addEventListener("load", () => {
      setTimeout(() => {
        const mode = ${JSON.stringify(mode)};
        if (mode === "peers") {
          const openBtns = [...document.querySelectorAll(".peer-actions button")].filter(b => b.textContent === "Open");
          if (openBtns[0]) openBtns[0].click();
        } else if (mode === "settings") {
          document.querySelector('.tab[data-tab="settings"]')?.click();
        } else if (mode === "diagnostics") {
          document.querySelector('.tab[data-tab="diag"]')?.click();
        }
      }, 250);
    });
  </script>`;
  return rawHtml.replace("</head>", `${mockScript}</head>`);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/popup.html" && url.searchParams.has("mode")) {
    const mode = url.searchParams.get("mode") || "peers";
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(makeHarnessHtml(mode));
    return;
  }
  const rel = url.pathname.replace(/^\/+/, "");
  const filePath = path.join(distDir, rel);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    const mime =
      ext === ".js"
        ? "text/javascript; charset=utf-8"
        : ext === ".css"
          ? "text/css; charset=utf-8"
          : ext === ".png"
            ? "image/png"
            : "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime });
    res.end(fs.readFileSync(filePath));
    return;
  }
  res.writeHead(404);
  res.end("Not found");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

const shots = [
  { mode: "peers", file: "peers.png", height: 590 },
  { mode: "settings", file: "settings.png", height: 590 },
  { mode: "diagnostics", file: "diagnostics.png", height: 590 },
];

function runChrome(args, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(chromeBin, args, { stdio: "inherit" });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Chrome timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "meshbook-shot-"));

try {
  for (const shot of shots) {
    const target = path.join(outDir, shot.file);
    const code = await runChrome([
      "--headless=new",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-extensions",
      "--hide-scrollbars",
      "--force-device-scale-factor=2",
      `--window-size=400,${shot.height}`,
      "--virtual-time-budget=1200",
      `--screenshot=${target}`,
      `http://127.0.0.1:${port}/popup.html?snapshot=1&mode=${shot.mode}`,
    ]);
    if (code !== 0 || !fs.existsSync(target)) {
      console.error(`Failed capturing ${shot.file}: status=${code}`);
      server.close();
      process.exit(code ?? 1);
    }
    console.log(`Captured ${target}`);
  }
} finally {
  fs.rmSync(userDataDir, { recursive: true, force: true });
}

server.close();
