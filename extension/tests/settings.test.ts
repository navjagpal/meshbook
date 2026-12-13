import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONTROL_URL,
  DEFAULT_DOH_URL,
  buildDoHList,
  buildSafePeerUrl,
  normalizeSettings,
  requiredOptionalOrigins,
  sanitizeHostname,
  validateAuthBrowseUrl,
} from "../src/shared/settings.ts";

describe("settings validation", () => {
  it("normalizes empty input to safe defaults", () => {
    const s = normalizeSettings({});
    assert.equal(s.controlURL, DEFAULT_CONTROL_URL);
    assert.equal(s.dohURL, DEFAULT_DOH_URL);
    assert.equal(s.enableMagicDNS, true);
    assert.equal(s.acceptSubnetRoutes, true);
    assert.equal(s.ephemeral, false);
    assert.equal(s.vpnConfigName, "MeshBook");
  });

  it("sanitizes hostnames to valid DNS labels", () => {
    assert.equal(sanitizeHostname("  My Chromebook! "), "my-chromebook");
    assert.equal(sanitizeHostname("---foo_bar---"), "foo-bar");
  });

  it("accepts custom Headscale control URLs and strips trailing slashes", () => {
    const s = normalizeSettings({
      controlURL: "https://headscale.example.com/",
      dohURL: "https://dns.quad9.net/dns-query",
    });
    assert.equal(s.controlURL, "https://headscale.example.com");
    assert.equal(s.dohURL, "https://dns.quad9.net/dns-query");
  });

  it("rejects non-HTTPS URLs for control server and DoH", () => {
    assert.throws(() =>
      normalizeSettings({ controlURL: "javascript:alert(1)" })
    );
    assert.throws(() =>
      normalizeSettings({ controlURL: "http://headscale.example.com" })
    );
    assert.throws(() =>
      normalizeSettings({ dohURL: "http://1.1.1.1/dns-query" })
    );
  });

  it("validates auth browse URLs strictly to https://", () => {
    assert.equal(
      validateAuthBrowseUrl("https://login.tailscale.com/a/abc123"),
      "https://login.tailscale.com/a/abc123"
    );
    assert.throws(() => validateAuthBrowseUrl("javascript:alert(1)"));
    assert.throws(() => validateAuthBrowseUrl("chrome://settings"));
    assert.throws(() => validateAuthBrowseUrl("http://login.tailscale.com/a/1"));
  });

  it("validates peer URLs against authority/path injection and bad ports", () => {
    assert.equal(
      buildSafePeerUrl("http", "homelab.tailnet.ts.net.", "8080"),
      "http://homelab.tailnet.ts.net:8080/"
    );
    assert.equal(
      buildSafePeerUrl("https", "100.64.0.5", ""),
      "https://100.64.0.5/"
    );
    assert.throws(() => buildSafePeerUrl("http", "evil.com@trusted.ts.net", ""));
    assert.throws(() => buildSafePeerUrl("http", "peer/../../admin", ""));
    assert.throws(() => buildSafePeerUrl("javascript", "homelab", ""));
    assert.throws(() => buildSafePeerUrl("http", "homelab", "99999"));
  });

  it("appends IP-literal fallback DoH servers without duplicates", () => {
    assert.deepEqual(buildDoHList("https://dns.quad9.net/dns-query"), [
      "https://dns.quad9.net/dns-query",
      "https://1.1.1.1/dns-query",
      "https://8.8.8.8/dns-query",
    ]);
    assert.deepEqual(buildDoHList("https://1.1.1.1/dns-query"), [
      "https://1.1.1.1/dns-query",
      "https://8.8.8.8/dns-query",
    ]);
  });

  it("computes optional host origins only for non-default custom servers", () => {
    assert.deepEqual(
      requiredOptionalOrigins({
        controlURL: DEFAULT_CONTROL_URL,
        dohURL: DEFAULT_DOH_URL,
      }),
      []
    );
    assert.deepEqual(
      requiredOptionalOrigins({
        controlURL: "https://controlplane.tailscale.com",
        dohURL: "https://8.8.8.8/dns-query",
      }),
      []
    );
    assert.deepEqual(
      requiredOptionalOrigins({
        controlURL: "https://headscale.example.com:8443/control",
        dohURL: "https://dns.quad9.net/dns-query",
      }),
      ["https://headscale.example.com/*", "https://dns.quad9.net/*"]
    );
  });

  it("keeps manifest.json within Chrome Web Store length limits", () => {
    const manifestPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "manifest.json"
    );
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      name: string;
      short_name?: string;
      description: string;
    };
    assert.ok(
      manifest.name.length <= 45,
      `manifest.name too long (${manifest.name.length} > 45)`
    );
    assert.ok(
      (manifest.short_name?.length ?? 0) <= 12,
      `manifest.short_name too long`
    );
    assert.ok(
      manifest.description.length <= 132,
      `manifest.description too long (${manifest.description.length} > 132)`
    );
  });
});
