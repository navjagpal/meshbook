# Security Policy — MeshBook

## Cryptographic & Trust Model

* WireGuard key generation, Noise handshakes, and packet encryption run locally inside the bundled WebAssembly binary (`tailscale.wasm`), compiled directly from upstream `tailscale.com` and `wireguard-go`.
* Node keys and IPN state are stored in Chrome's extension-isolated `chrome.storage.local`.
* No remote code is fetched or executed; `tailscale.wasm` and `wasm_exec.js` are bundled statically inside the extension package.
* Split-tunnel routing (`100.64.0.0/10` + optional IPv4 subnet routes) intentionally excludes `0.0.0.0/0` so control-plane and DERP WebSockets never loop through the VPN.

## Reporting a Vulnerability

If you discover a security vulnerability in MeshBook, please do **not** open a public issue with exploit details. Instead, use GitHub's **Private Vulnerability Reporting** ("Security → Advisories → Report a vulnerability") on the repository so it can be assessed and patched before public disclosure.
