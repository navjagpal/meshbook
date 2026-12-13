// Copyright (c) 2026 Tailscale ChromeOS WASM contributors
// SPDX-License-Identifier: BSD-3-Clause

// Package vpnconfig captures Tailscale's router and DNS updates and translates
// them into ChromeOS chrome.vpnProvider.setParameters() JSON payloads.
package vpnconfig

import (
	"fmt"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"

	"tailscale.com/net/dns"
	"tailscale.com/wgengine/router"
)

const (
	// TailnetCGNAT is Tailscale's IPv4 address block (100.64.0.0/10).
	TailnetCGNAT = "100.64.0.0/10"

	// Quad100IP is Tailscale's MagicDNS IPv4 service address.
	Quad100IP = "100.100.100.100"

	// DefaultMTU is the WireGuard tunnel MTU advertised to ChromeOS.
	DefaultMTU = 1280
)

// ChromeOSParameters matches chrome.vpnProvider.Parameters (IPv4-only).
type ChromeOSParameters struct {
	Address       string   `json:"address"`
	MTU           string   `json:"mtu"`
	InclusionList []string `json:"inclusionList"`
	ExclusionList []string `json:"exclusionList"`
	DNSServers    []string `json:"dnsServers"`
	DomainSearch  []string `json:"domainSearch,omitempty"`
	Reconnect     string   `json:"reconnect"`
}

// Options controls how Tailscale routing/DNS state maps to ChromeOS VPN parameters.
type Options struct {
	EnableMagicDNS     bool
	AcceptSubnetRoutes bool
	FallbackDNS        []string // Used if MagicDNS is disabled (ChromeOS requires >=1 dnsServer)
}

// Manager implements both router.Router and dns.OSConfigurator, batching updates
// and invoking OnChange when wgengine flushes ReconfigureVPN.
type Manager struct {
	mu       sync.Mutex
	opts     Options
	router   *router.Config
	dns      dns.OSConfig
	hasDNS   bool
	onChange func(ChromeOSParameters)
	onSuffix func([]string)
}

// New creates a new ChromeOS VPN configuration manager.
func New(opts Options, onChange func(ChromeOSParameters), onSuffix func([]string)) *Manager {
	if len(opts.FallbackDNS) == 0 {
		opts.FallbackDNS = []string{"1.1.1.1", "8.8.8.8"}
	}
	return &Manager{
		opts:     opts,
		onChange: onChange,
		onSuffix: onSuffix,
	}
}

// SetOptions updates runtime toggles (MagicDNS, AcceptSubnetRoutes).
func (m *Manager) SetOptions(opts Options) {
	m.mu.Lock()
	if len(opts.FallbackDNS) == 0 {
		opts.FallbackDNS = []string{"1.1.1.1", "8.8.8.8"}
	}
	m.opts = opts
	m.mu.Unlock()
}

// --- router.Router implementation ---

func (m *Manager) Up() error { return nil }

func (m *Manager) Set(cfg *router.Config) error {
	m.mu.Lock()
	m.router = cfg
	m.mu.Unlock()
	// Also emit immediately when an IPv4 address becomes available so ChromeOS
	// receives parameters even if DNS reconfig runs separately or later.
	_ = m.ReconfigureVPN()
	return nil
}

func (m *Manager) Close() error { return nil }

// --- dns.OSConfigurator implementation ---

func (m *Manager) SetDNS(cfg dns.OSConfig) error {
	m.mu.Lock()
	m.dns = cfg
	m.hasDNS = true
	suffixCb := m.onSuffix
	domains := cleanSearchDomains(cfg)
	m.mu.Unlock()

	if suffixCb != nil {
		suffixCb(domains)
	}
	return nil
}

func (m *Manager) SupportsSplitDNS() bool { return false }

func (m *Manager) GetBaseConfig() (dns.OSConfig, error) {
	// Return fallback base nameservers so Tailscale's dns.Manager.Set() succeeds
	// cleanly on js/wasm (where OS resolv.conf is unavailable) and invokes
	// ReconfigureVPN(). Actual public DNS resolution is handled by dnsproxy DoH.
	m.mu.Lock()
	fallbacks := append([]string(nil), m.opts.FallbackDNS...)
	m.mu.Unlock()

	ns := make([]netip.Addr, 0, len(fallbacks))
	for _, raw := range fallbacks {
		if ip, err := netip.ParseAddr(raw); err == nil {
			ns = append(ns, ip)
		}
	}
	if len(ns) == 0 {
		ns = []netip.Addr{
			netip.MustParseAddr("1.1.1.1"),
			netip.MustParseAddr("8.8.8.8"),
		}
	}
	return dns.OSConfig{Nameservers: ns}, nil
}

// ReconfigureVPN is passed as wgengine.Config.ReconfigureVPN. It computes the
// latest ChromeOSParameters and emits them if a valid IPv4 address is assigned.
func (m *Manager) ReconfigureVPN() error {
	params, ok := m.BuildParameters()
	if !ok {
		return nil
	}
	m.mu.Lock()
	cb := m.onChange
	m.mu.Unlock()
	if cb != nil {
		cb(params)
	}
	return nil
}

// BuildParameters builds ChromeOSParameters from the latest Tailscale router & DNS state.
// Returns (params, false) if no IPv4 tailnet address has been assigned yet.
func (m *Manager) BuildParameters() (ChromeOSParameters, bool) {
	m.mu.Lock()
	rcfg := m.router
	dcfg := m.dns
	opts := m.opts
	m.mu.Unlock()

	if rcfg == nil {
		return ChromeOSParameters{}, false
	}

	var ipv4Addr netip.Prefix
	for _, p := range rcfg.LocalAddrs {
		if p.Addr().Is4() {
			ipv4Addr = netip.PrefixFrom(p.Addr(), 32)
			break
		}
	}
	if !ipv4Addr.IsValid() {
		return ChromeOSParameters{}, false
	}

	mtu := rcfg.NewMTU
	if mtu <= 0 {
		mtu = DefaultMTU
	}

	// Build IPv4 inclusion list: always include 100.64.0.0/10 for tailnet peers & quad-100.
	inclusions := []string{TailnetCGNAT}
	seenInc := map[string]bool{TailnetCGNAT: true}

	if opts.AcceptSubnetRoutes {
		for _, r := range rcfg.Routes {
			if !r.Addr().Is4() {
				continue
			}
			// Safety guard: reject default and overly broad routes (/0 through /7,
			// including split-default 0.0.0.0/1 + 128.0.0.0/1) and loopback 127.0.0.0/8
			// so a rogue or misconfigured peer cannot hijack internet traffic or loop
			// DERP/control WebSockets into the tunnel.
			if r.Bits() < 8 || r.Addr().IsLoopback() {
				continue
			}
			cidr := r.Masked().String()
			if !seenInc[cidr] {
				seenInc[cidr] = true
				inclusions = append(inclusions, cidr)
			}
		}
	}

	// ChromeOS shill expects at least one exclusion entry. Always exclude loopback
	// and our IP-literal DoH fallback endpoints (1.1.1.1, 8.8.8.8) so a subnet
	// route can never blackhole or hijack public DNS fallback.
	exclusions := []string{"127.0.0.1/32", "1.1.1.1/32", "8.8.8.8/32"}
	seenExc := map[string]bool{
		"127.0.0.1/32": true,
		"1.1.1.1/32":   true,
		"8.8.8.8/32":   true,
	}
	for _, r := range rcfg.LocalRoutes {
		if !r.Addr().Is4() || r.Bits() == 0 {
			continue
		}
		cidr := r.Masked().String()
		if !seenExc[cidr] && !seenInc[cidr] {
			seenExc[cidr] = true
			exclusions = append(exclusions, cidr)
		}
	}

	var dnsServers []string
	var domainSearch []string
	if opts.EnableMagicDNS {
		dnsServers = []string{Quad100IP}
		domainSearch = cleanSearchDomains(dcfg)
	} else {
		dnsServers = append([]string(nil), opts.FallbackDNS...)
	}

	return ChromeOSParameters{
		Address:       fmt.Sprintf("%s/32", ipv4Addr.Addr().String()),
		MTU:           strconv.Itoa(mtu),
		InclusionList: inclusions,
		ExclusionList: exclusions,
		DNSServers:    dnsServers,
		DomainSearch:  domainSearch,
		Reconnect:     "true",
	}, true
}

func cleanSearchDomains(cfg dns.OSConfig) []string {
	var out []string
	for _, fqdn := range cfg.SearchDomains {
		d := strings.Trim(strings.ToLower(string(fqdn)), ".")
		if d != "" && !slices.Contains(out, d) {
			out = append(out, d)
		}
	}
	return out
}
