// Copyright (c) 2026 Tailscale ChromeOS WASM contributors
// SPDX-License-Identifier: BSD-3-Clause

// Package vpntun implements a wireguard-go tun.Device bridged to ChromeOS's
// chrome.vpnProvider packet callbacks.
package vpntun

import (
	"errors"
	"io"
	"os"
	"sync"
	"sync/atomic"

	"github.com/tailscale/wireguard-go/tun"
)

const (
	// DefaultMTU is Tailscale's standard WireGuard tunnel MTU.
	DefaultMTU = 1280

	// DefaultBatchSize is the max packet batch size exchanged per Read/Write.
	DefaultBatchSize = 16

	// DefaultQueueDepth buffers packets arriving from ChromeOS before Read drains them.
	DefaultQueueDepth = 256
)

// PacketHandler intercepts a raw IP packet arriving from ChromeOS.
// If it returns true, the packet was handled locally (e.g. MagicDNS/DoH)
// and should not be forwarded into WireGuard.
type PacketHandler func(pkt []byte) bool

// OutboundSink sends a raw IP packet back to ChromeOS (chrome.vpnProvider.sendPacket).
type OutboundSink func(pkt []byte)

// Stats snapshots packet counters for UI diagnostics.
type Stats struct {
	RxPackets      uint64 `json:"rxPackets"`      // OS -> Tailscale
	RxBytes        uint64 `json:"rxBytes"`
	TxPackets      uint64 `json:"txPackets"`      // Tailscale -> OS
	TxBytes        uint64 `json:"txBytes"`
	DroppedRx      uint64 `json:"droppedRx"`      // Dropped due to full queue
	InterceptedDNS uint64 `json:"interceptedDns"` // Handled by local DNS proxy
}

// Device implements github.com/tailscale/wireguard-go/tun.Device.
var _ tun.Device = (*Device)(nil)

type Device struct {
	name      string
	mtu       int
	batchSize int

	inbound chan []byte
	events  chan tun.Event
	closed  chan struct{}

	closeOnce sync.Once
	isClosed  atomic.Bool

	mu          sync.RWMutex
	onOutbound  OutboundSink
	onIntercept PacketHandler

	rxPackets      atomic.Uint64
	rxBytes        atomic.Uint64
	txPackets      atomic.Uint64
	txBytes        atomic.Uint64
	droppedRx      atomic.Uint64
	interceptedDNS atomic.Uint64
}

// Config configures a new Device.
type Config struct {
	Name       string
	MTU        int
	BatchSize  int
	QueueDepth int
	OnOutbound OutboundSink
}

// New creates a new chrome.vpnProvider-backed tun.Device.
func New(cfg Config) *Device {
	name := cfg.Name
	if name == "" {
		name = "chromeos-vpn0"
	}
	mtu := cfg.MTU
	if mtu <= 0 {
		mtu = DefaultMTU
	}
	batch := cfg.BatchSize
	if batch <= 0 {
		batch = DefaultBatchSize
	}
	depth := cfg.QueueDepth
	if depth <= 0 {
		depth = DefaultQueueDepth
	}

	d := &Device{
		name:       name,
		mtu:        mtu,
		batchSize:  batch,
		inbound:    make(chan []byte, depth),
		events:     make(chan tun.Event, 4),
		closed:     make(chan struct{}),
		onOutbound: cfg.OnOutbound,
	}
	d.events <- tun.EventUp
	return d
}

// SetOutboundSink replaces the callback invoked when sending IP packets to ChromeOS.
func (d *Device) SetOutboundSink(sink OutboundSink) {
	d.mu.Lock()
	d.onOutbound = sink
	d.mu.Unlock()
}

// SetInterceptHandler registers a hook called for every packet arriving from ChromeOS
// before it enters WireGuard (used to intercept UDP packets to 100.100.100.100:53).
func (d *Device) SetInterceptHandler(fn PacketHandler) {
	d.mu.Lock()
	d.onIntercept = fn
	d.mu.Unlock()
}

// InjectFromOS delivers a raw IP packet received from chrome.vpnProvider.onPacketReceived.
// The caller retains ownership of pkt; InjectFromOS copies it if queued.
func (d *Device) InjectFromOS(pkt []byte) bool {
	if len(pkt) == 0 || d.isClosed.Load() {
		return false
	}

	d.rxPackets.Add(1)
	d.rxBytes.Add(uint64(len(pkt)))

	d.mu.RLock()
	intercept := d.onIntercept
	d.mu.RUnlock()

	if intercept != nil && intercept(pkt) {
		d.interceptedDNS.Add(1)
		return true
	}

	if len(pkt) > d.mtu {
		d.droppedRx.Add(1)
		return false
	}

	cp := make([]byte, len(pkt))
	copy(cp, pkt)

	select {
	case d.inbound <- cp:
		return true
	case <-d.closed:
		return false
	default:
		d.droppedRx.Add(1)
		return false
	}
}

// SendToOS sends a locally generated IP packet (such as a MagicDNS/DoH reply)
// directly back to ChromeOS via the outbound sink.
func (d *Device) SendToOS(pkt []byte) {
	if len(pkt) == 0 || d.isClosed.Load() {
		return
	}
	d.mu.RLock()
	sink := d.onOutbound
	d.mu.RUnlock()
	if sink == nil {
		return
	}
	d.txPackets.Add(1)
	d.txBytes.Add(uint64(len(pkt)))
	sink(pkt)
}

// Stats returns a snapshot of packet/byte counters.
func (d *Device) Stats() Stats {
	return Stats{
		RxPackets:      d.rxPackets.Load(),
		RxBytes:        d.rxBytes.Load(),
		TxPackets:      d.txPackets.Load(),
		TxBytes:        d.txBytes.Load(),
		DroppedRx:      d.droppedRx.Load(),
		InterceptedDNS: d.interceptedDNS.Load(),
	}
}

// File implements tun.Device. Virtual TUN devices have no OS file descriptor.
func (d *Device) File() *os.File { return nil }

// Read implements tun.Reader, copying 1..len(packets) incoming OS packets into
// slab with tun.ReadPacketSpacing bytes reserved before, between, and after packets.
func (d *Device) Read(slab []byte, packets []tun.ReadPacket) (int, error) {
	if len(packets) == 0 {
		return 0, nil
	}
	const spacing = tun.ReadPacketSpacing
	if len(slab) < 2*spacing {
		return 0, errors.New("vpntun: slab smaller than 2*ReadPacketSpacing")
	}

	var first []byte
	select {
	case first = <-d.inbound:
	case <-d.closed:
		return 0, io.EOF
	}

	n := 0
	cursor := 0
	appendPacket := func(pkt []byte) bool {
		start := cursor + spacing
		end := start + len(pkt)
		if end+spacing > len(slab) {
			return false
		}
		copy(slab[start:end], pkt)
		packets[n] = tun.ReadPacket{
			Offset: start,
			Size:   len(pkt),
		}
		cursor = end
		n++
		return true
	}

	if !appendPacket(first) {
		return 0, tun.ErrTooManySegments
	}

	// Drain additional queued packets while slab can hold at least a full MTU packet + spacing.
	for n < len(packets) && cursor+spacing+d.mtu+spacing <= len(slab) {
		select {
		case pkt := <-d.inbound:
			if !appendPacket(pkt) {
				return n, nil
			}
		default:
			return n, nil
		}
	}
	return n, nil
}

// Write implements tun.Device, delivering decrypted IP packets from Tailscale to ChromeOS.
func (d *Device) Write(bufs [][]byte, offset int) (int, error) {
	if d.isClosed.Load() {
		return 0, os.ErrClosed
	}

	d.mu.RLock()
	sink := d.onOutbound
	d.mu.RUnlock()

	written := 0
	for _, buf := range bufs {
		if offset >= len(buf) {
			continue
		}
		pkt := buf[offset:]
		if len(pkt) == 0 {
			continue
		}
		d.txPackets.Add(1)
		d.txBytes.Add(uint64(len(pkt)))
		if sink != nil {
			sink(pkt)
		}
		written++
	}
	return written, nil
}

// MTU implements tun.Device.
func (d *Device) MTU() (int, error) {
	return d.mtu, nil
}

// Name implements tun.Device.
func (d *Device) Name() (string, error) {
	return d.name, nil
}

// Events implements tun.Device.
func (d *Device) Events() <-chan tun.Event {
	return d.events
}

// BatchSize implements tun.Device.
func (d *Device) BatchSize() int {
	return d.batchSize
}

// Close implements tun.Device.
func (d *Device) Close() error {
	d.closeOnce.Do(func() {
		d.isClosed.Store(true)
		close(d.closed)
		close(d.events)
	})
	return nil
}
