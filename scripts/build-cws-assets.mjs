// Generates exact-dimension Chrome Web Store listing assets (128x128 icon,
// 1280x800 showcase screenshots, 440x280 small promo tile, 1400x560 marquee tile)
// using local headless Chrome at 1x exact pixel dimensions.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shotsDir = path.join(rootDir, "docs", "screenshots");
const outDir = path.join(rootDir, "docs", "store-assets");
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

// Copy exact 128x128 icon
const iconSrc = path.join(rootDir, "dist", "icons", "icon128.png");
if (fs.existsSync(iconSrc)) {
  fs.copyFileSync(iconSrc, path.join(outDir, "store-icon-128x128.png"));
}

const LOGO_SVG = `<svg viewBox="0 0 36 36" width="44" height="44" xmlns="http://www.w3.org/2000/svg">
  <rect width="36" height="36" rx="8" fill="#151c28" stroke="#2f3d56" stroke-width="1.2"/>
  <circle cx="10" cy="10" r="2.6" fill="#3a475e"/>
  <circle cx="18" cy="10" r="2.6" fill="#4c8dff"/>
  <circle cx="26" cy="10" r="2.6" fill="#3a475e"/>
  <circle cx="10" cy="18" r="2.6" fill="#4c8dff"/>
  <circle cx="18" cy="18" r="2.6" fill="#2ecc71"/>
  <circle cx="26" cy="18" r="2.6" fill="#4c8dff"/>
  <circle cx="10" cy="26" r="2.6" fill="#3a475e"/>
  <circle cx="18" cy="26" r="2.6" fill="#4c8dff"/>
  <circle cx="26" cy="26" r="2.6" fill="#3a475e"/>
</svg>`;

function renderScreenshotSlide({ eyebrow, title, subtitle, bullets, imgFile }) {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1280px; height: 800px; overflow: hidden;
    background: radial-gradient(900px 560px at 80% 20%, rgba(76,141,255,0.22), transparent 70%),
                radial-gradient(600px 420px at 18% 85%, rgba(46,204,113,0.12), transparent 70%),
                #0b0f16;
    color: #eaf0fa;
    font: 18px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex; align-items: center; justify-content: space-between;
    padding: 58px 86px;
    gap: 56px;
  }
  .left { flex: 1; max-width: 630px; }
  .brand { display: inline-flex; align-items: center; gap: 14px; font-size: 26px; font-weight: 750; margin-bottom: 24px; }
  .eyebrow {
    display: inline-block; font-size: 13px; font-weight: 700; letter-spacing: 0.06em;
    text-transform: uppercase; color: #8ab8ff; background: rgba(76,141,255,0.14);
    border: 1px solid rgba(76,141,255,0.38); padding: 5px 12px; border-radius: 999px;
    margin-bottom: 20px;
  }
  h1 { font-size: 46px; line-height: 1.12; letter-spacing: -0.02em; margin-bottom: 18px; }
  .sub { color: #9aa8c0; font-size: 20px; line-height: 1.5; margin-bottom: 28px; }
  ul { list-style: none; display: grid; gap: 14px; }
  li { display: flex; align-items: flex-start; gap: 12px; color: #d5dfef; font-size: 17px; }
  .check {
    flex-shrink: 0; width: 22px; height: 22px; border-radius: 50%; margin-top: 2px;
    background: rgba(46,204,113,0.16); border: 1px solid rgba(46,204,113,0.5);
    color: #2ecc71; font-size: 13px; font-weight: 800;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .right { flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
  .frame {
    border-radius: 18px; overflow: hidden;
    border: 1px solid #2e3b52;
    box-shadow: 0 32px 72px rgba(0,0,0,0.65), 0 0 0 1px rgba(255,255,255,0.04);
    background: #151c28;
  }
  .frame img { display: block; width: 430px; height: auto; }
  .foot { margin-top: 32px; font-size: 13px; color: #71819c; }
</style>
</head>
<body>
  <div class="left">
    <div class="brand">${LOGO_SVG}<span>MeshBook</span></div><br/>
    <div class="eyebrow">${eyebrow}</div>
    <h1>${title}</h1>
    <p class="sub">${subtitle}</p>
    <ul>
      ${bullets.map((b) => `<li><span class="check">✓</span><span>${b}</span></li>`).join("")}
    </ul>
    <div class="foot">Open Source (BSD-3-Clause) · Unofficial ChromeOS client for Tailscale &amp; Headscale</div>
  </div>
  <div class="right">
    <div class="frame"><img src="/shots/${imgFile}" alt=""/></div>
  </div>
</body>
</html>`;
}

function renderPromoSmall() {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 440px; height: 280px; overflow: hidden;
    background: radial-gradient(360px 260px at 82% 20%, rgba(76,141,255,0.28), transparent 72%),
                radial-gradient(260px 220px at 15% 88%, rgba(46,204,113,0.16), transparent 70%),
                #0b0f16;
    color: #eef3fb;
    font: 15px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    padding: 30px 32px;
    display: flex; flex-direction: column; justify-content: space-between;
  }
  .top { display: flex; align-items: center; gap: 12px; }
  .name { font-size: 28px; font-weight: 800; letter-spacing: -0.02em; }
  .tag {
    display: inline-block; margin-top: 12px; font-size: 11px; font-weight: 700;
    letter-spacing: 0.06em; text-transform: uppercase; color: #8ab8ff;
    background: rgba(76,141,255,0.16); border: 1px solid rgba(76,141,255,0.4);
    padding: 3px 9px; border-radius: 999px;
  }
  .headline { font-size: 19px; font-weight: 650; line-height: 1.28; margin-top: 10px; }
  .sub { font-size: 13px; color: #96a5be; margin-top: 8px; }
</style>
</head>
<body>
  <div>
    <div class="top">${LOGO_SVG}<span class="name">MeshBook</span></div>
    <div class="tag">ChromeOS · WebAssembly VPN</div>
  </div>
  <div>
    <div class="headline">Tailscale &amp; Headscale on ChromeOS</div>
    <div class="sub">Native chrome.vpnProvider · No Android app or Linux needed</div>
  </div>
</body>
</html>`;
}

function renderPromoMarquee() {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1400px; height: 560px; overflow: hidden;
    background: radial-gradient(820px 520px at 78% 22%, rgba(76,141,255,0.24), transparent 70%),
                radial-gradient(520px 420px at 14% 85%, rgba(46,204,113,0.14), transparent 70%),
                #0b0f16;
    color: #eef3fb;
    font: 18px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    padding: 52px 86px;
    display: flex; align-items: center; justify-content: space-between; gap: 56px;
  }
  .left { flex: 1; max-width: 740px; }
  .top { display: flex; align-items: center; gap: 14px; margin-bottom: 18px; }
  .name { font-size: 30px; font-weight: 800; }
  .pill {
    font-size: 12px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase;
    color: #2ecc71; background: rgba(46,204,113,0.14); border: 1px solid rgba(46,204,113,0.45);
    padding: 4px 11px; border-radius: 999px;
  }
  h1 { font-size: 52px; line-height: 1.1; letter-spacing: -0.025em; margin-bottom: 18px; }
  p { font-size: 21px; color: #9aa8c0; margin-bottom: 24px; }
  .chips { display: flex; gap: 12px; flex-wrap: wrap; }
  .chip {
    font-size: 14px; font-weight: 600; color: #d6e2f5;
    background: #151c28; border: 1px solid #2a364c; padding: 7px 14px; border-radius: 9px;
  }
  .right { flex-shrink: 0; }
  .frame {
    border-radius: 16px; overflow: hidden; border: 1px solid #2e3b52;
    box-shadow: 0 28px 64px rgba(0,0,0,0.65); background: #151c28;
  }
  .frame img { display: block; width: 350px; height: auto; }
</style>
</head>
<body>
  <div class="left">
    <div class="top">${LOGO_SVG}<span class="name">MeshBook</span><span class="pill">Open Source · WASM</span></div>
    <h1>Tailscale &amp; Headscale on ChromeOS — natively.</h1>
    <p>Pure WebAssembly WireGuard bridged into ChromeOS's native chrome.vpnProvider. No Android app, no Linux container, zero telemetry.</p>
    <div class="chips">
      <span class="chip">Native ChromeOS VPN</span>
      <span class="chip">MagicDNS + DoH</span>
      <span class="chip">Tailscale &amp; Headscale</span>
      <span class="chip">Minimal Permissions</span>
    </div>
  </div>
  <div class="right">
    <div class="frame"><img src="/shots/peers.png" alt=""/></div>
  </div>
</body>
</html>`;
}

const PAGES = {
  "screenshot-1-peers-1280x800.png": {
    w: 1280,
    h: 800,
    html: renderScreenshotSlide({
      eyebrow: "Native ChromeOS VPN",
      title: "Reach your tailnet from any Chrome tab.",
      subtitle:
        "MeshBook bridges Tailscale's Go WireGuard client compiled to WebAssembly straight into ChromeOS's native chrome.vpnProvider stack.",
      bullets: [
        "No Android app or Linux (Crostini) container required",
        "1-click Hostname/IP copy and inline http/https port launcher",
        "Works with Chrome tabs, PWAs, and ChromeOS Terminal SSH",
      ],
      imgFile: "peers.png",
    }),
  },
  "screenshot-2-settings-1280x800.png": {
    w: 1280,
    h: 800,
    html: renderScreenshotSlide({
      eyebrow: "Tailscale & Headscale",
      title: "Built for privacy and minimal permissions.",
      subtitle:
        "Connect to Tailscale or your own HTTPS Headscale server with on-demand host permissions and local-only key storage.",
      bullets: [
        "MagicDNS (100.100.100.100) + IP-literal DoH fallback (1.1.1.1 / 8.8.8.8)",
        "Optional IPv4 subnet routing with split-tunnel safety guards",
        "Pre-auth keys auto-clear after login; zero browsing history access",
      ],
      imgFile: "settings.png",
    }),
  },
  "screenshot-3-diagnostics-1280x800.png": {
    w: 1280,
    h: 800,
    html: renderScreenshotSlide({
      eyebrow: "Transparent Diagnostics",
      title: "Inspect packets, MagicDNS, and live logs.",
      subtitle:
        "See real-time tunnel counters, active ChromeOS VPN parameters, and test DNS or HTTP connectivity directly inside the popup.",
      bullets: [
        "Live OS <-> Tailscale packet counters and DNS proxy stats",
        "Built-in MagicDNS / DoH resolver probe and tailnet HTTP fetch",
        "Local-only in-memory logs with auth tokens automatically redacted",
      ],
      imgFile: "diagnostics.png",
    }),
  },
  "promo-small-440x280.png": { w: 440, h: 280, html: renderPromoSmall() },
  "promo-marquee-1400x560.png": { w: 1400, h: 560, html: renderPromoMarquee() },
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname.startsWith("/page/")) {
    const key = decodeURIComponent(url.pathname.slice("/page/".length));
    const page = PAGES[key];
    if (!page) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page.html);
    return;
  }
  if (url.pathname.startsWith("/shots/")) {
    const file = path.basename(url.pathname);
    const full = path.join(shotsDir, file);
    if (fs.existsSync(full)) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(fs.readFileSync(full));
      return;
    }
  }
  res.writeHead(404);
  res.end("Not found");
});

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

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "meshbook-cws-"));

try {
  for (const [filename, spec] of Object.entries(PAGES)) {
    const target = path.join(outDir, filename);
    const code = await runChrome([
      "--headless=new",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-extensions",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      `--window-size=${spec.w},${spec.h}`,
      "--virtual-time-budget=800",
      `--screenshot=${target}`,
      `http://127.0.0.1:${port}/page/${encodeURIComponent(filename)}`,
    ]);
    if (code !== 0 || !fs.existsSync(target)) {
      console.error(`Failed generating ${filename} (code=${code})`);
      process.exit(code ?? 1);
    }
    const buf = fs.readFileSync(target);
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    console.log(`Generated ${filename}: ${w}x${h} (${(buf.length / 1024).toFixed(1)} KB)`);
  }
} finally {
  fs.rmSync(userDataDir, { recursive: true, force: true });
  server.close();
}
