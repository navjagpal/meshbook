// Copyright (c) 2026 Tailscale ChromeOS WASM contributors
// SPDX-License-Identifier: BSD-3-Clause

package dnsproxy

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultDoHURL uses Cloudflare's IP-literal DoH endpoint (valid TLS cert for 1.1.1.1)
	// so resolving public domains has zero circular DNS dependency even when ChromeOS
	// routes all system DNS queries to 100.100.100.100.
	DefaultDoHURL = "https://1.1.1.1/dns-query"

	// FallbackDoHURL uses Google's IP-literal DoH endpoint as secondary fallback.
	FallbackDoHURL = "https://8.8.8.8/dns-query"

	dohContentType    = "application/dns-message"
	queryTimeout      = 4 * time.Second
	maxInFlight       = 64
	maxDNSUDPPayload  = 1280 - 20 - 8 // Fits within 1280-byte WireGuard/vpnProvider MTU
)

// LocalResolver is satisfied by Tailscale's *dns.Manager.
type LocalResolver interface {
	Query(ctx context.Context, bs []byte, family string, from netip.AddrPort) ([]byte, error)
}

// Proxy handles IPv4/UDP DNS packets addressed to 100.100.100.100:53.
type Proxy struct {
	local  LocalResolver
	client *http.Client
	send   func(pkt []byte)
	logf   func(format string, args ...any)
	sem    chan struct{}

	mu            sync.RWMutex
	magicSuffixes []string // lowercase suffixes without leading/trailing dot, e.g. "tail1234.ts.net"
	dohURLs       []string
}

// Config configures a Proxy.
type Config struct {
	Local   LocalResolver
	Client  *http.Client // defaults to http.DefaultClient (browser fetch() in js/wasm)
	Send    func(pkt []byte)
	DoHURLs []string
	Logf    func(format string, args ...any)
}

// New creates a new DNS proxy.
func New(cfg Config) *Proxy {
	client := cfg.Client
	if client == nil {
		client = http.DefaultClient
	}
	dohURLs := cfg.DoHURLs
	if len(dohURLs) == 0 {
		dohURLs = []string{DefaultDoHURL, FallbackDoHURL}
	}
	logf := cfg.Logf
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &Proxy{
		local:   cfg.Local,
		client:  client,
		send:    cfg.Send,
		logf:    logf,
		sem:     make(chan struct{}, maxInFlight),
		dohURLs: append([]string(nil), dohURLs...),
	}
}

// SetMagicSuffixes updates the tailnet search/MagicDNS domains (e.g. "tail1234.ts.net").
func (p *Proxy) SetMagicSuffixes(suffixes []string) {
	cleaned := make([]string, 0, len(suffixes))
	for _, s := range suffixes {
		s = strings.Trim(strings.ToLower(strings.TrimSpace(s)), ".")
		if s != "" {
			cleaned = append(cleaned, s)
		}
	}
	p.mu.Lock()
	p.magicSuffixes = cleaned
	p.mu.Unlock()
}

// SetDoHURLs updates the upstream DNS-over-HTTPS URLs used for non-tailnet lookups.
func (p *Proxy) SetDoHURLs(urls []string) {
	cleaned := make([]string, 0, len(urls))
	for _, u := range urls {
		u = strings.TrimSpace(u)
		if u != "" {
			cleaned = append(cleaned, u)
		}
	}
	if len(cleaned) == 0 {
		cleaned = []string{DefaultDoHURL, FallbackDoHURL}
	}
	p.mu.Lock()
	p.dohURLs = cleaned
	p.mu.Unlock()
}

// HandlePacket inspects a raw IP packet from ChromeOS. If it is a UDP DNS query
// to 100.100.100.100:53, HandlePacket spawns bounded async resolution and returns true.
func (p *Proxy) HandlePacket(raw []byte) bool {
	pkt, ok := ParseIPv4UDPDNS(raw, Quad100)
	if !ok {
		return false
	}
	select {
	case p.sem <- struct{}{}:
		go func() {
			defer func() { <-p.sem }()
			p.servePacket(pkt)
		}()
	default:
		p.logf("dnsproxy: dropping DNS query (max %d concurrent in-flight)", maxInFlight)
	}
	return true
}

func (p *Proxy) servePacket(pkt UDPPacket) {
	ctx, cancel := context.WithTimeout(context.Background(), queryTimeout)
	defer cancel()

	respDNS := p.Resolve(ctx, pkt.Payload, pkt.Src)
	if len(respDNS) == 0 {
		respDNS = BuildServFail(pkt.Payload)
	}
	if len(respDNS) == 0 || p.send == nil {
		return
	}
	respDNS = TruncateForMTU(pkt.Payload, respDNS, maxDNSUDPPayload)

	reply, err := BuildIPv4UDP(pkt.Dst, pkt.Src, respDNS)
	if err != nil {
		p.logf("dnsproxy: build reply failed: %v", err)
		return
	}
	p.send(reply)
}

// Resolve answers a raw DNS wire query using Tailscale MagicDNS for tailnet names
// and DNS-over-HTTPS for public internet names.
func (p *Proxy) Resolve(ctx context.Context, query []byte, from netip.AddrPort) []byte {
	qname := ExtractQueryName(query)
	singleLabel := qname != "" && !strings.Contains(qname, ".")
	tailnetOnly := p.isTailnetDomain(qname) || singleLabel

	// Always keep tailnet domains and single-label internal hostnames strictly
	// local so private names never leak to public DoH resolvers.
	if tailnetOnly {
		if p.local != nil {
			resp, err := p.local.Query(ctx, query, "udp", from)
			if err == nil && len(resp) >= 12 {
				return resp
			}
		}
		if singleLabel {
			return BuildNXDomain(query)
		}
		return BuildServFail(query)
	}

	// For public domains, also check if Tailscale MagicDNS has a SplitDNS/override answer
	// ONLY when it succeeds cleanly with NOERROR; otherwise forward via browser DoH.
	if p.local != nil && strings.Contains(qname, ".") {
		localCtx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
		resp, err := p.local.Query(localCtx, query, "udp", from)
		cancel()
		if err == nil && len(resp) >= 12 && DNSRCode(resp) == 0 {
			return resp
		}
	}

	resp, err := p.queryDoH(ctx, query)
	if err != nil {
		p.logf("dnsproxy: DoH query for %q failed: %v", qname, err)
		return BuildServFail(query)
	}
	return resp
}

func (p *Proxy) isTailnetDomain(qname string) bool {
	if qname == "" {
		return false
	}
	if qname == "ts.net" || strings.HasSuffix(qname, ".ts.net") {
		return true
	}
	if isCGNATReverse(qname) {
		return true
	}
	p.mu.RLock()
	suffixes := p.magicSuffixes
	p.mu.RUnlock()
	for _, s := range suffixes {
		if qname == s || strings.HasSuffix(qname, "."+s) {
			return true
		}
	}
	return false
}

// isCGNATReverse checks whether an in-addr.arpa name falls strictly in 100.64.0.0/10 (100.64..127.*).
func isCGNATReverse(qname string) bool {
	const suffix = ".100.in-addr.arpa"
	if !strings.HasSuffix(qname, suffix) {
		return false
	}
	prefix := strings.TrimSuffix(qname, suffix)
	parts := strings.Split(prefix, ".")
	if len(parts) == 0 {
		return false
	}
	secondOctet, err := strconv.Atoi(parts[len(parts)-1])
	if err != nil {
		return false
	}
	return secondOctet >= 64 && secondOctet <= 127
}

func (p *Proxy) queryDoH(ctx context.Context, query []byte) ([]byte, error) {
	if len(query) < 12 {
		return nil, fmt.Errorf("short DNS query (%d bytes)", len(query))
	}
	p.mu.RLock()
	urls := append([]string(nil), p.dohURLs...)
	p.mu.RUnlock()

	var lastErr error
	for _, u := range urls {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(query))
		if err != nil {
			lastErr = err
			continue
		}
		req.Header.Set("Content-Type", dohContentType)
		req.Header.Set("Accept", dohContentType)

		res, err := p.client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		ct := strings.ToLower(strings.TrimSpace(res.Header.Get("Content-Type")))
		body, readErr := io.ReadAll(io.LimitReader(res.Body, 65536))
		res.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}
		if res.StatusCode != http.StatusOK {
			lastErr = fmt.Errorf("DoH %s returned HTTP %d", u, res.StatusCode)
			continue
		}
		if !strings.HasPrefix(ct, dohContentType) {
			lastErr = fmt.Errorf("DoH %s returned unexpected Content-Type %q", u, ct)
			continue
		}
		if len(body) < 12 {
			lastErr = fmt.Errorf("DoH %s returned short response (%d bytes)", u, len(body))
			continue
		}
		// Validate TXID matches query and QR=1 (response) flag is set.
		if body[0] != query[0] || body[1] != query[1] || body[2]&0x80 == 0 {
			lastErr = fmt.Errorf("DoH %s returned mismatched TXID or non-response", u)
			continue
		}
		return body, nil
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no DoH servers configured")
	}
	return nil, lastErr
}
