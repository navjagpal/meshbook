// Copyright (c) 2026 Tailscale ChromeOS WASM contributors
// SPDX-License-Identifier: BSD-3-Clause

package vpnconfig

import (
	"net/netip"
	"slices"
	"testing"

	"tailscale.com/net/dns"
	"tailscale.com/util/dnsname"
	"tailscale.com/wgengine/router"
)

func TestBuildParametersIPv4FilteringAndMagicDNS(t *testing.T) {
	var emitted *ChromeOSParameters
	var suffixes []string

	mgr := New(
		Options{EnableMagicDNS: true, AcceptSubnetRoutes: true},
		func(p ChromeOSParameters) {
			cp := p
			emitted = &cp
		},
		func(s []string) {
			suffixes = s
		},
	)

	// Before router config is set, BuildParameters returns false.
	if _, ok := mgr.BuildParameters(); ok {
		t.Fatalf("expected ok=false before router config")
	}

	_ = mgr.Set(&router.Config{
		LocalAddrs: []netip.Prefix{
			netip.MustParsePrefix("fd7a:115c:a1e0::1/128"), // IPv6 should be skipped
			netip.MustParsePrefix("100.64.12.34/32"),
		},
		Routes: []netip.Prefix{
			netip.MustParsePrefix("100.64.0.0/10"),
			netip.MustParsePrefix("192.168.50.0/24"),
			netip.MustParsePrefix("0.0.0.0/0"),   // Must be excluded by safety guard
			netip.MustParsePrefix("0.0.0.0/1"),   // Split-default hijack attempt
			netip.MustParsePrefix("128.0.0.0/1"), // Split-default hijack attempt
			netip.MustParsePrefix("127.0.0.0/8"), // Loopback must be rejected
			netip.MustParsePrefix("fd7a:115c:a1e0::/48"),
		},
		LocalRoutes: []netip.Prefix{
			netip.MustParsePrefix("192.168.1.0/24"),
		},
		NewMTU: 1280,
	})

	_ = mgr.SetDNS(dns.OSConfig{
		Nameservers: []netip.Addr{netip.MustParseAddr("100.100.100.100")},
		SearchDomains: []dnsname.FQDN{
			"tail1234.ts.net.",
			"corp.internal.",
		},
	})

	if err := mgr.ReconfigureVPN(); err != nil {
		t.Fatalf("ReconfigureVPN error: %v", err)
	}
	if emitted == nil {
		t.Fatalf("expected ReconfigureVPN to emit parameters")
	}
	if emitted.Address != "100.64.12.34/32" {
		t.Fatalf("unexpected address: %s", emitted.Address)
	}
	if emitted.MTU != "1280" {
		t.Fatalf("unexpected mtu: %s", emitted.MTU)
	}
	if !slices.Equal(emitted.InclusionList, []string{"100.64.0.0/10", "192.168.50.0/24"}) {
		t.Fatalf("unexpected inclusionList: %v", emitted.InclusionList)
	}
	if !slices.Equal(emitted.ExclusionList, []string{"127.0.0.1/32", "1.1.1.1/32", "8.8.8.8/32", "192.168.1.0/24"}) {
		t.Fatalf("unexpected exclusionList: %v", emitted.ExclusionList)
	}
	if !slices.Equal(emitted.DNSServers, []string{"100.100.100.100"}) {
		t.Fatalf("unexpected dnsServers: %v", emitted.DNSServers)
	}
	if !slices.Equal(emitted.DomainSearch, []string{"tail1234.ts.net", "corp.internal"}) {
		t.Fatalf("unexpected domainSearch: %v", emitted.DomainSearch)
	}
	if !slices.Equal(suffixes, []string{"tail1234.ts.net", "corp.internal"}) {
		t.Fatalf("unexpected suffix callback: %v", suffixes)
	}
}

func TestBuildParametersSubnetsDisabledAndNoMagicDNS(t *testing.T) {
	mgr := New(Options{
		EnableMagicDNS:     false,
		AcceptSubnetRoutes: false,
		FallbackDNS:        []string{"9.9.9.9"},
	}, nil, nil)

	_ = mgr.Set(&router.Config{
		LocalAddrs: []netip.Prefix{netip.MustParsePrefix("100.100.1.2/32")},
		Routes: []netip.Prefix{
			netip.MustParsePrefix("10.0.0.0/8"),
		},
	})

	params, ok := mgr.BuildParameters()
	if !ok {
		t.Fatalf("expected ok=true")
	}
	if !slices.Equal(params.InclusionList, []string{"100.64.0.0/10"}) {
		t.Fatalf("expected only tailnet CGNAT when subnets disabled, got %v", params.InclusionList)
	}
	if !slices.Equal(params.DNSServers, []string{"9.9.9.9"}) {
		t.Fatalf("expected fallback DNS, got %v", params.DNSServers)
	}
	if len(params.DomainSearch) != 0 {
		t.Fatalf("expected empty domainSearch when MagicDNS disabled, got %v", params.DomainSearch)
	}

	base, err := mgr.GetBaseConfig()
	if err != nil {
		t.Fatalf("GetBaseConfig returned unexpected error: %v", err)
	}
	if len(base.Nameservers) != 1 || base.Nameservers[0].String() != "9.9.9.9" {
		t.Fatalf("unexpected GetBaseConfig nameservers: %v", base.Nameservers)
	}
}
