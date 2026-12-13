// Copyright (c) 2026 Tailscale ChromeOS WASM contributors
// SPDX-License-Identifier: BSD-3-Clause

// Package dnsproxy intercepts IPv4/UDP DNS queries destined for Tailscale's
// MagicDNS IP (100.100.100.100:53), resolves tailnet names via Tailscale's
// local DNS manager, and falls back to DNS-over-HTTPS (DoH) via browser fetch()
// for public domains where WASM cannot open raw UDP sockets.
package dnsproxy

import (
	"encoding/binary"
	"errors"
	"net/netip"
	"strings"
)

const (
	ipProtoUDP = 17
	dnsPort    = 53
)

// Quad100 is Tailscale's MagicDNS IPv4 service address.
var Quad100 = netip.AddrFrom4([4]byte{100, 100, 100, 100})

// UDPPacket represents a parsed IPv4/UDP packet.
type UDPPacket struct {
	Src     netip.AddrPort
	Dst     netip.AddrPort
	Payload []byte
}

// ParseIPv4UDPDNS parses a raw IP packet and returns a UDPPacket if (and only if)
// it is a valid, non-fragmented IPv4 UDP packet destined to targetIP:53.
func ParseIPv4UDPDNS(raw []byte, targetIP netip.Addr) (UDPPacket, bool) {
	if len(raw) < 28 {
		return UDPPacket{}, false
	}
	if raw[0]>>4 != 4 {
		return UDPPacket{}, false
	}
	ihl := int(raw[0]&0x0f) * 4
	if ihl < 20 || len(raw) < ihl+8 {
		return UDPPacket{}, false
	}
	// Ignore fragmented IPv4 packets (MF flag or non-zero fragment offset).
	flagsFrag := binary.BigEndian.Uint16(raw[6:8])
	if flagsFrag&0x3fff != 0 {
		return UDPPacket{}, false
	}
	if raw[9] != ipProtoUDP {
		return UDPPacket{}, false
	}
	totalLen := int(binary.BigEndian.Uint16(raw[2:4]))
	if totalLen < ihl+8 || totalLen > len(raw) {
		return UDPPacket{}, false
	}

	var src4, dst4 [4]byte
	copy(src4[:], raw[12:16])
	copy(dst4[:], raw[16:20])
	dstAddr := netip.AddrFrom4(dst4)
	if dstAddr != targetIP {
		return UDPPacket{}, false
	}

	udp := raw[ihl:totalLen]
	srcPort := binary.BigEndian.Uint16(udp[0:2])
	dstPort := binary.BigEndian.Uint16(udp[2:4])
	if dstPort != dnsPort {
		return UDPPacket{}, false
	}
	udpLen := int(binary.BigEndian.Uint16(udp[4:6]))
	if udpLen < 8 || udpLen > len(udp) {
		return UDPPacket{}, false
	}

	payload := make([]byte, udpLen-8)
	copy(payload, udp[8:udpLen])
	return UDPPacket{
		Src:     netip.AddrPortFrom(netip.AddrFrom4(src4), srcPort),
		Dst:     netip.AddrPortFrom(dstAddr, dstPort),
		Payload: payload,
	}, true
}

// BuildIPv4UDP constructs a complete IPv4 + UDP packet with valid IPv4 header
// and UDP checksums.
func BuildIPv4UDP(src, dst netip.AddrPort, payload []byte) ([]byte, error) {
	if !src.Addr().Is4() || !dst.Addr().Is4() {
		return nil, errors.New("dnsproxy: only IPv4 addresses are supported")
	}
	udpLen := 8 + len(payload)
	totalLen := 20 + udpLen
	if totalLen > 65535 {
		return nil, errors.New("dnsproxy: packet exceeds IPv4 max length")
	}

	pkt := make([]byte, totalLen)
	// IPv4 header
	pkt[0] = 0x45 // Version 4, IHL 5 (20 bytes)
	pkt[1] = 0x00 // DSCP/ECN
	binary.BigEndian.PutUint16(pkt[2:4], uint16(totalLen))
	binary.BigEndian.PutUint16(pkt[4:6], 0)      // Identification
	binary.BigEndian.PutUint16(pkt[6:8], 0x4000) // Don't Fragment
	pkt[8] = 64                                  // TTL
	pkt[9] = ipProtoUDP
	src4 := src.Addr().As4()
	dst4 := dst.Addr().As4()
	copy(pkt[12:16], src4[:])
	copy(pkt[16:20], dst4[:])
	binary.BigEndian.PutUint16(pkt[10:12], ipChecksum(pkt[:20]))

	// UDP header
	udp := pkt[20:]
	binary.BigEndian.PutUint16(udp[0:2], src.Port())
	binary.BigEndian.PutUint16(udp[2:4], dst.Port())
	binary.BigEndian.PutUint16(udp[4:6], uint16(udpLen))
	copy(udp[8:], payload)
	csum := udpChecksum(src4, dst4, udp)
	if csum == 0 {
		csum = 0xffff // RFC 768: zero checksum is transmitted as all ones
	}
	binary.BigEndian.PutUint16(udp[6:8], csum)

	return pkt, nil
}

// ExtractQueryName returns the lowercase first QNAME from a DNS wire message
// (without trailing dot), or "" if malformed.
func ExtractQueryName(dnsMsg []byte) string {
	if len(dnsMsg) < 12 {
		return ""
	}
	qdCount := binary.BigEndian.Uint16(dnsMsg[4:6])
	if qdCount == 0 {
		return ""
	}
	off := 12
	var labels []string
	for off < len(dnsMsg) {
		l := int(dnsMsg[off])
		off++
		if l == 0 {
			return strings.ToLower(strings.Join(labels, "."))
		}
		if l&0xc0 != 0 || off+l > len(dnsMsg) {
			return ""
		}
		labels = append(labels, string(dnsMsg[off:off+l]))
		off += l
	}
	return ""
}

// DNSRCode extracts the 4-bit RCODE from a DNS response message.
func DNSRCode(dnsMsg []byte) int {
	if len(dnsMsg) < 4 {
		return -1
	}
	return int(dnsMsg[3] & 0x0f)
}

// BuildServFail creates a minimal SERVFAIL DNS response matching the query's ID and question.
func BuildServFail(query []byte) []byte {
	return buildErrorResponse(query, 2)
}

// BuildNXDomain creates a minimal NXDOMAIN DNS response matching the query's ID and question.
func BuildNXDomain(query []byte) []byte {
	return buildErrorResponse(query, 3)
}

// TruncateForMTU ensures a DNS response fits within maxUDPPayload bytes by
// returning a minimal TC=1 (truncated) header+question if oversized so the OS retries over TCP.
func TruncateForMTU(query, resp []byte, maxUDPPayload int) []byte {
	if len(resp) <= maxUDPPayload {
		return resp
	}
	if len(query) < 12 {
		return resp[:12]
	}
	out := make([]byte, len(query))
	copy(out, query)
	// QR=1, preserve RD, set TC=1 (0x02), RA=1, preserve RCODE from resp if present.
	out[2] = (query[2] & 0x01) | 0x82
	rcode := byte(0)
	if len(resp) >= 4 {
		rcode = resp[3] & 0x0f
	}
	out[3] = 0x80 | rcode
	binary.BigEndian.PutUint16(out[6:8], 0)
	binary.BigEndian.PutUint16(out[8:10], 0)
	binary.BigEndian.PutUint16(out[10:12], 0)
	return out
}

func buildErrorResponse(query []byte, rcode byte) []byte {
	if len(query) < 12 {
		return nil
	}
	resp := make([]byte, len(query))
	copy(resp, query)
	// QR=1 (response), preserve RD, set RA=1, set RCODE
	resp[2] = (query[2] & 0x01) | 0x80
	resp[3] = 0x80 | (rcode & 0x0f)
	// Zero ANCOUNT, NSCOUNT, ARCOUNT
	binary.BigEndian.PutUint16(resp[6:8], 0)
	binary.BigEndian.PutUint16(resp[8:10], 0)
	binary.BigEndian.PutUint16(resp[10:12], 0)
	return resp
}

func ipChecksum(header []byte) uint16 {
	var sum uint32
	for i := 0; i < len(header); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(header[i : i+2]))
	}
	for sum > 0xffff {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	return ^uint16(sum)
}

func udpChecksum(src, dst [4]byte, udp []byte) uint16 {
	var sum uint32
	sum += uint32(binary.BigEndian.Uint16(src[0:2]))
	sum += uint32(binary.BigEndian.Uint16(src[2:4]))
	sum += uint32(binary.BigEndian.Uint16(dst[0:2]))
	sum += uint32(binary.BigEndian.Uint16(dst[2:4]))
	sum += uint32(ipProtoUDP)
	sum += uint32(len(udp))

	n := len(udp)
	for i := 0; i+1 < n; i += 2 {
		sum += uint32(binary.BigEndian.Uint16(udp[i : i+2]))
	}
	if n%2 == 1 {
		sum += uint32(udp[n-1]) << 8
	}
	for sum > 0xffff {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	return ^uint16(sum)
}
