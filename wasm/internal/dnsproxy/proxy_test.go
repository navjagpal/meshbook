// Copyright (c) 2026 Tailscale ChromeOS WASM contributors
// SPDX-License-Identifier: BSD-3-Clause

package dnsproxy

import (
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

func makeDNSQuery(id uint16, name string) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{byte(id >> 8), byte(id), 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00})
	for _, label := range strings.Split(strings.Trim(name, "."), ".") {
		buf.WriteByte(byte(len(label)))
		buf.WriteString(label)
	}
	buf.Write([]byte{0x00, 0x00, 0x01, 0x00, 0x01})
	return buf.Bytes()
}

func makeDNSAnswer(query []byte, rcode byte) []byte {
	resp := append([]byte(nil), query...)
	resp[2] = 0x81
	resp[3] = 0x80 | (rcode & 0x0f)
	if rcode == 0 {
		binary.BigEndian.PutUint16(resp[6:8], 1)
		// Pointer to QNAME (0xc00c), Type A, Class IN, TTL 60, RDLEN 4, IP 100.64.0.9
		resp = append(resp, 0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3c, 0x00, 0x04, 100, 64, 0, 9)
	}
	return resp
}

type fakeLocalResolver struct {
	fn func(qname string, query []byte) ([]byte, error)
}

func (f fakeLocalResolver) Query(_ context.Context, bs []byte, _ string, _ netip.AddrPort) ([]byte, error) {
	return f.fn(ExtractQueryName(bs), bs)
}

func TestIPv4UDPBuildParseAndChecksums(t *testing.T) {
	src := netip.MustParseAddrPort("100.64.0.2:54321")
	dst := netip.MustParseAddrPort("100.100.100.100:53")
	payload := makeDNSQuery(0xabcd, "homelab.tail1234.ts.net")

	raw, err := BuildIPv4UDP(src, dst, payload)
	if err != nil {
		t.Fatalf("BuildIPv4UDP failed: %v", err)
	}

	// Verify IPv4 header checksum sums to 0xffff (so ipChecksum returns 0).
	if c := ipChecksum(raw[:20]); c != 0 {
		t.Fatalf("invalid IPv4 header checksum residual: 0x%04x", c)
	}
	// Verify UDP checksum validates cleanly.
	if c := udpChecksum(src.Addr().As4(), dst.Addr().As4(), raw[20:]); c != 0 {
		t.Fatalf("invalid UDP checksum residual: 0x%04x", c)
	}

	parsed, ok := ParseIPv4UDPDNS(raw, Quad100)
	if !ok {
		t.Fatalf("ParseIPv4UDPDNS rejected valid quad-100 DNS packet")
	}
	if parsed.Src != src || parsed.Dst != dst {
		t.Fatalf("unexpected endpoints: src=%v dst=%v", parsed.Src, parsed.Dst)
	}
	if !bytes.Equal(parsed.Payload, payload) {
		t.Fatalf("payload mismatch")
	}
	if qname := ExtractQueryName(parsed.Payload); qname != "homelab.tail1234.ts.net" {
		t.Fatalf("unexpected qname %q", qname)
	}

	// Non-quad100 destination must NOT be intercepted.
	otherDst := netip.MustParseAddrPort("100.64.0.5:53")
	otherRaw, _ := BuildIPv4UDP(src, otherDst, payload)
	if _, ok := ParseIPv4UDPDNS(otherRaw, Quad100); ok {
		t.Fatalf("should not intercept non-quad100 DNS packet")
	}
}

func TestProxyMagicDNSAndDoHFallback(t *testing.T) {
	dohHits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dohHits++
		if r.Header.Get("Content-Type") != dohContentType {
			t.Errorf("expected Content-Type %s, got %s", dohContentType, r.Header.Get("Content-Type"))
		}
		q, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", dohContentType)
		_, _ = w.Write(makeDNSAnswer(q, 0))
	}))
	defer srv.Close()

	localHits := 0
	local := fakeLocalResolver{
		fn: func(qname string, q []byte) ([]byte, error) {
			localHits++
			if strings.HasSuffix(qname, ".ts.net") {
				return makeDNSAnswer(q, 0), nil
			}
			// Simulate WASM inability to forward upstream UDP -> SERVFAIL
			return BuildServFail(q), nil
		},
	}

	proxy := New(Config{
		Local:   local,
		Client:  srv.Client(),
		DoHURLs: []string{srv.URL},
	})
	proxy.SetMagicSuffixes([]string{"tail1234.ts.net."})

	from := netip.MustParseAddrPort("100.64.0.2:40000")

	// 1. Tailnet query must be answered locally with ZERO DoH calls.
	tsResp := proxy.Resolve(context.Background(), makeDNSQuery(1, "nas.tail1234.ts.net"), from)
	if DNSRCode(tsResp) != 0 {
		t.Fatalf("expected NOERROR for tailnet query, got rcode=%d", DNSRCode(tsResp))
	}
	if dohHits != 0 || localHits != 1 {
		t.Fatalf("expected localHits=1 dohHits=0, got local=%d doh=%d", localHits, dohHits)
	}

	// 2. Public domain falls back cleanly to DoH when local returns SERVFAIL.
	pubResp := proxy.Resolve(context.Background(), makeDNSQuery(2, "example.com"), from)
	if DNSRCode(pubResp) != 0 {
		t.Fatalf("expected NOERROR for public DoH query, got rcode=%d", DNSRCode(pubResp))
	}
	if dohHits != 1 {
		t.Fatalf("expected dohHits=1, got %d", dohHits)
	}

	// 3. Single-label internal hostname must NOT leak to public DoH.
	shortResp := proxy.Resolve(context.Background(), makeDNSQuery(3, "internal-nas"), from)
	if DNSRCode(shortResp) == 0 {
		t.Fatalf("expected non-zero rcode for unknown single-label host")
	}
	if dohHits != 1 {
		t.Fatalf("single-label hostname leaked to public DoH (dohHits=%d)", dohHits)
	}

	// 4. CGNAT reverse DNS precision: 100.64..127.* is tailnet, 100.1.* is public.
	if !isCGNATReverse("1.0.64.100.in-addr.arpa") || !isCGNATReverse("5.2.127.100.in-addr.arpa") {
		t.Fatalf("expected 100.64..127.* to be CGNAT reverse")
	}
	if isCGNATReverse("1.0.1.100.in-addr.arpa") || isCGNATReverse("1.0.128.100.in-addr.arpa") {
		t.Fatalf("expected 100.1.* and 100.128.* NOT to be CGNAT reverse")
	}

	// 5. MTU truncation sets TC=1 for oversized replies.
	q := makeDNSQuery(4, "big.example.com")
	big := make([]byte, 2000)
	copy(big, q)
	big[2] = 0x81
	big[3] = 0x80
	trunc := TruncateForMTU(q, big, maxDNSUDPPayload)
	if len(trunc) > maxDNSUDPPayload || trunc[2]&0x02 == 0 {
		t.Fatalf("expected truncated TC=1 DNS reply <= %d bytes, got len=%d flags=0x%02x", maxDNSUDPPayload, len(trunc), trunc[2])
	}
}
