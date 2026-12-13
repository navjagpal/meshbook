// Copyright (c) 2026 Tailscale ChromeOS WASM contributors
// SPDX-License-Identifier: BSD-3-Clause

package vpntun

import (
	"bytes"
	"io"
	"sync"
	"testing"

	"github.com/tailscale/wireguard-go/tun"
)

func TestDeviceReadWriteBatchAndStats(t *testing.T) {
	var mu sync.Mutex
	var outbound [][]byte

	dev := New(Config{
		Name:      "test-vpn0",
		MTU:       1280,
		BatchSize: 4,
		OnOutbound: func(pkt []byte) {
			mu.Lock()
			cp := append([]byte(nil), pkt...)
			outbound = append(outbound, cp)
			mu.Unlock()
		},
	})
	defer dev.Close()

	if name, _ := dev.Name(); name != "test-vpn0" {
		t.Fatalf("unexpected name %q", name)
	}
	if mtu, _ := dev.MTU(); mtu != 1280 {
		t.Fatalf("unexpected mtu %d", mtu)
	}
	if ev := <-dev.Events(); ev != tun.EventUp {
		t.Fatalf("expected initial EventUp, got %v", ev)
	}

	p1 := []byte{0x45, 0x00, 0x00, 0x14, 1, 2, 3, 4}
	p2 := []byte{0x45, 0x00, 0x00, 0x14, 5, 6, 7, 8}
	if !dev.InjectFromOS(p1) || !dev.InjectFromOS(p2) {
		t.Fatalf("InjectFromOS failed")
	}

	slab := make([]byte, 65536)
	packets := make([]tun.ReadPacket, 4)

	n, err := dev.Read(slab, packets)
	if err != nil {
		t.Fatalf("Read error: %v", err)
	}
	if n != 2 {
		t.Fatalf("expected batch of 2 packets, got %d", n)
	}
	if packets[0].Offset < tun.ReadPacketSpacing {
		t.Fatalf("packet 0 offset %d < ReadPacketSpacing %d", packets[0].Offset, tun.ReadPacketSpacing)
	}
	if packets[1].Offset-(packets[0].Offset+packets[0].Size) < tun.ReadPacketSpacing {
		t.Fatalf("insufficient spacing between packets 0 and 1")
	}
	if !bytes.Equal(slab[packets[0].Offset:packets[0].Offset+packets[0].Size], p1) {
		t.Fatalf("packet 0 mismatch")
	}
	if !bytes.Equal(slab[packets[1].Offset:packets[1].Offset+packets[1].Size], p2) {
		t.Fatalf("packet 1 mismatch")
	}

	// Test Write with offset -> OnOutbound sink
	const offset = 16
	wbuf := make([]byte, offset+len(p1))
	copy(wbuf[offset:], p1)
	wn, err := dev.Write([][]byte{wbuf}, offset)
	if err != nil || wn != 1 {
		t.Fatalf("Write returned (%d, %v)", wn, err)
	}

	mu.Lock()
	if len(outbound) != 1 || !bytes.Equal(outbound[0], p1) {
		t.Fatalf("outbound mismatch: %v", outbound)
	}
	mu.Unlock()

	st := dev.Stats()
	if st.RxPackets != 2 || st.TxPackets != 1 {
		t.Fatalf("unexpected stats: %+v", st)
	}
}

func TestDeviceInterceptHandler(t *testing.T) {
	dev := New(Config{QueueDepth: 2})
	defer dev.Close()

	intercepted := 0
	dev.SetInterceptHandler(func(pkt []byte) bool {
		if len(pkt) > 0 && pkt[0] == 0xaa {
			intercepted++
			return true
		}
		return false
	})

	dev.InjectFromOS([]byte{0xaa, 0x01})
	dev.InjectFromOS([]byte{0xbb, 0x02})

	if intercepted != 1 {
		t.Fatalf("expected 1 intercepted packet, got %d", intercepted)
	}

	slab := make([]byte, 4096)
	packets := make([]tun.ReadPacket, 2)
	n, err := dev.Read(slab, packets)
	if err != nil || n != 1 || slab[packets[0].Offset] != 0xbb {
		t.Fatalf("expected non-intercepted packet 0xbb, got n=%d err=%v", n, err)
	}
	if st := dev.Stats(); st.InterceptedDNS != 1 {
		t.Fatalf("expected InterceptedDNS=1, got %d", st.InterceptedDNS)
	}
}

func TestDeviceCloseUnblocksRead(t *testing.T) {
	dev := New(Config{})
	done := make(chan error, 1)
	go func() {
		_, err := dev.Read(make([]byte, 4096), make([]tun.ReadPacket, 1))
		done <- err
	}()
	_ = dev.Close()
	if err := <-done; err != io.EOF {
		t.Fatalf("expected io.EOF after Close, got %v", err)
	}
}
