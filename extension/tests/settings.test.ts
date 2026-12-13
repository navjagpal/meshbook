import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_CONTROL_URL,
  DEFAULT_DOH_URL,
  buildDoHList,
  normalizeSettings,
  requiredOptionalOrigins,
  sanitizeHostname,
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

  it("rejects non-HTTP(S) URLs", () => {
    assert.throws(() =>
      normalizeSettings({ controlURL: "javascript:alert(1)" })
    );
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
});
