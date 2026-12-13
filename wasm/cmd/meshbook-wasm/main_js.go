// Copyright (c) 2026 Tailscale ChromeOS WASM contributors
// SPDX-License-Identifier: BSD-3-Clause

//go:build js && wasm

// Command tailscale-wasm builds a WebAssembly module that runs a Tailscale
// WireGuard + DERP-over-WebSocket node inside a ChromeOS MV3 extension and
// bridges raw IPv4 packets directly to chrome.vpnProvider.
package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"syscall/js"
	"time"

	"tailscale.com/control/controlclient"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnauth"
	"tailscale.com/ipn/ipnlocal"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/net/netns"
	"tailscale.com/net/tsdial"
	"tailscale.com/tailcfg"
	"tailscale.com/tsd"
	"tailscale.com/types/logid"
	"tailscale.com/types/views"
	"tailscale.com/wgengine"
	"tailscale.com/wgengine/netstack"

	"github.com/navjagpal/meshbook/internal/dnsproxy"
	"github.com/navjagpal/meshbook/internal/vpnconfig"
	"github.com/navjagpal/meshbook/internal/vpntun"
)

func main() {
	js.Global().Set("createTailscaleVPN", js.FuncOf(func(this js.Value, args []js.Value) any {
		if len(args) != 1 {
			panic("Usage: createTailscaleVPN(config)")
		}
		return createTailscaleVPN(args[0])
	}))
	// Keep Go WASM runtime alive indefinitely.
	select {}
}

type vpnNode struct {
	tun        *vpntun.Device
	cfgMgr     *vpnconfig.Manager
	dnsProxy   *dnsproxy.Proxy
	ns         *netstack.Impl
	dialer     *tsdial.Dialer
	lb         *ipnlocal.LocalBackend
	controlURL string
	authKey    string
	hostname   string
	acceptSubs bool

	cbMu       sync.RWMutex
	callbacks  js.Value
	hasCB      bool
	logEnabled bool
}

func createTailscaleVPN(jsConfig js.Value) map[string]any {
	netns.SetEnabled(false)

	var store ipn.StateStore
	if jsStorage := jsConfig.Get("stateStorage"); !jsStorage.IsUndefined() && !jsStorage.IsNull() {
		store = &jsStateStore{storage: jsStorage}
	} else {
		store = new(mem.Store)
	}

	controlURL := ipn.DefaultControlURL
	if v := jsConfig.Get("controlURL"); v.Type() == js.TypeString && strings.TrimSpace(v.String()) != "" {
		controlURL = strings.TrimSpace(v.String())
	}

	var authKey string
	if v := jsConfig.Get("authKey"); v.Type() == js.TypeString {
		authKey = strings.TrimSpace(v.String())
	}

	hostname := fmt.Sprintf("meshbook-%04x", rand.Uint32N(0xffff))
	if v := jsConfig.Get("hostname"); v.Type() == js.TypeString && strings.TrimSpace(v.String()) != "" {
		hostname = strings.TrimSpace(v.String())
	}

	ephemeral := false
	if v := jsConfig.Get("ephemeral"); v.Type() == js.TypeBoolean {
		ephemeral = v.Bool()
	}

	enableMagicDNS := true
	if v := jsConfig.Get("enableMagicDNS"); v.Type() == js.TypeBoolean {
		enableMagicDNS = v.Bool()
	}

	acceptSubnets := true
	if v := jsConfig.Get("acceptSubnetRoutes"); v.Type() == js.TypeBoolean {
		acceptSubnets = v.Bool()
	}

	var dohURLs []string
	if v := jsConfig.Get("dohURLs"); !v.IsUndefined() && !v.IsNull() && v.Length() > 0 {
		for i := 0; i < v.Length(); i++ {
			if item := v.Index(i); item.Type() == js.TypeString {
				if s := strings.TrimSpace(item.String()); s != "" {
					dohURLs = append(dohURLs, s)
				}
			}
		}
	}

	onPacketOutJS := jsConfig.Get("onPacketOut")

	node := &vpnNode{
		controlURL: controlURL,
		authKey:    authKey,
		hostname:   hostname,
		acceptSubs: acceptSubnets,
		logEnabled: true,
	}

	logf := func(format string, args ...any) {
		msg := fmt.Sprintf(format, args...)
		log.Print(msg)
		node.emitLog(msg)
	}

	// Custom tun.Device bridged to chrome.vpnProvider.onPacketReceived / sendPacket.
	tunDev := vpntun.New(vpntun.Config{
		Name: "chromeos-vpn0",
		MTU:  vpntun.DefaultMTU,
		OnOutbound: func(pkt []byte) {
			if onPacketOutJS.Type() != js.TypeFunction {
				return
			}
			jsBuf := js.Global().Get("Uint8Array").New(len(pkt))
			js.CopyBytesToJS(jsBuf, pkt)
			onPacketOutJS.Invoke(jsBuf)
		},
	})
	node.tun = tunDev

	// Translate Tailscale Router + DNS config updates into ChromeOS vpnProvider.setParameters JSON.
	var proxy *dnsproxy.Proxy
	cfgMgr := vpnconfig.New(
		vpnconfig.Options{
			EnableMagicDNS:     enableMagicDNS,
			AcceptSubnetRoutes: acceptSubnets,
		},
		func(params vpnconfig.ChromeOSParameters) {
			node.emitVPNParams(params)
		},
		func(suffixes []string) {
			if proxy != nil {
				proxy.SetMagicSuffixes(suffixes)
			}
		},
	)
	node.cfgMgr = cfgMgr

	sys := tsd.NewSystem()
	sys.Set(store)

	dialer := &tsdial.Dialer{Logf: logf}
	dialer.SetBus(sys.Bus.Get())

	eng, err := wgengine.NewUserspaceEngine(logf, wgengine.Config{
		Tun:            tunDev,
		Router:         cfgMgr,
		DNS:            cfgMgr,
		ReconfigureVPN: cfgMgr.ReconfigureVPN,
		Dialer:         dialer,
		SetSubsystem:   sys.Set,
		ControlKnobs:   sys.ControlKnobs(),
		HealthTracker:  sys.HealthTracker.Get(),
		ExtraRootCAs:   sys.ExtraRootCAs,
		Metrics:        sys.UserMetricsRegistry(),
		EventBus:       sys.Bus.Get(),
	})
	if err != nil {
		log.Fatalf("wgengine.NewUserspaceEngine: %v", err)
	}
	sys.Set(eng)

	// ProcessLocalIPs=false keeps normal peer TCP/UDP/ICMP flowing through our real
	// ChromeOS TUN device (vpntun), while CheckLocalTransportEndpoints=true lets
	// netstack intercept replies for outbound gVisor sockets (e.g. diagnostic testFetch).
	// Both flags must be set before ns.Start(lb).
	ns, err := netstack.Create(logf, sys.Tun.Get(), eng, sys.MagicSock.Get(), dialer, sys.DNSManager.Get(), sys.ProxyMapper())
	if err != nil {
		log.Fatalf("netstack.Create: %v", err)
	}
	ns.SetMetricsRegistry(sys.UserMetricsRegistry())
	sys.Set(ns)
	ns.ProcessLocalIPs = false
	ns.ProcessSubnets = false
	ns.CheckLocalTransportEndpoints = true
	node.ns = ns

	dialer.UseNetstackForIP = func(ip netip.Addr) bool {
		return true
	}
	dialer.NetstackDialTCP = func(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
		c, err := ns.DialContextTCP(ctx, dst)
		if err != nil {
			return nil, err
		}
		return c, nil
	}
	dialer.NetstackDialUDP = func(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
		c, err := ns.DialContextUDP(ctx, dst)
		if err != nil {
			return nil, err
		}
		return c, nil
	}

	// Hook MagicDNS + browser-DoH fallback onto UDP packets addressed to 100.100.100.100:53.
	proxy = dnsproxy.New(dnsproxy.Config{
		Local:   sys.DNSManager.Get(),
		Client:  http.DefaultClient,
		Send:    tunDev.SendToOS,
		DoHURLs: dohURLs,
		Logf:    logf,
	})
	node.dnsProxy = proxy
	tunDev.SetInterceptHandler(proxy.HandlePacket)

	sys.Tun.Get().Start()

	loginFlags := controlclient.LoginDefault
	if ephemeral {
		loginFlags = controlclient.LoginEphemeral
	}

	var pubLogID logid.PublicID
	lb, err := ipnlocal.NewLocalBackend(logf, pubLogID, sys, loginFlags)
	if err != nil {
		log.Fatalf("ipnlocal.NewLocalBackend: %v", err)
	}
	if err := ns.Start(lb); err != nil {
		log.Fatalf("netstack.Start: %v", err)
	}

	node.dialer = dialer
	node.lb = lb

	return map[string]any{
		"run": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 1 {
				log.Printf("Usage: run(callbacks)")
				return nil
			}
			node.run(args[0])
			return nil
		}),
		"injectPacket": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 1 {
				return false
			}
			jsArr := args[0]
			n := jsArr.Get("byteLength").Int()
			if n <= 0 {
				return false
			}
			buf := make([]byte, n)
			js.CopyBytesToGo(buf, jsArr)
			return node.tun.InjectFromOS(buf)
		}),
		"login": js.FuncOf(func(this js.Value, args []js.Value) any {
			go node.lb.StartLoginInteractive(context.Background())
			return nil
		}),
		"logout": js.FuncOf(func(this js.Value, args []js.Value) any {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				_ = node.lb.Logout(ctx, ipnauth.Self)
			}()
			return nil
		}),
		"setWantRunning": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 1 {
				return nil
			}
			want := args[0].Bool()
			go func() {
				_, _ = node.lb.EditPrefs(&ipn.MaskedPrefs{
					Prefs:          ipn.Prefs{WantRunning: want},
					WantRunningSet: true,
				})
			}()
			return nil
		}),
		"setTunnelActive": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 1 {
				return nil
			}
			active := args[0].Bool()
			logf("vpntun: ChromeOS OS tunnel active=%v", active)
			return nil
		}),
		"getVPNParams": js.FuncOf(func(this js.Value, args []js.Value) any {
			params, ok := node.cfgMgr.BuildParameters()
			if !ok {
				return ""
			}
			b, _ := json.Marshal(params)
			return string(b)
		}),
		"getStats": js.FuncOf(func(this js.Value, args []js.Value) any {
			b, _ := json.Marshal(node.tun.Stats())
			return string(b)
		}),
		"resolveDNS": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 1 {
				return makePromise(func() (any, error) {
					return nil, fmt.Errorf("usage: resolveDNS(hostname)")
				})
			}
			host := strings.TrimSpace(args[0].String())
			return node.resolveDNSForDiagnostics(host)
		}),
		"testFetch": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 1 {
				return makePromise(func() (any, error) {
					return nil, fmt.Errorf("usage: testFetch(url)")
				})
			}
			rawURL := strings.TrimSpace(args[0].String())
			return node.testFetch(rawURL)
		}),
	}
}

var jsIPNState = map[ipn.State]string{
	ipn.NoState:          "NoState",
	ipn.InUseOtherUser:   "InUseOtherUser",
	ipn.NeedsLogin:       "NeedsLogin",
	ipn.NeedsMachineAuth: "NeedsMachineAuth",
	ipn.Stopped:          "Stopped",
	ipn.Starting:         "Starting",
	ipn.Running:          "Running",
}

var jsMachineStatus = map[tailcfg.MachineStatus]string{
	tailcfg.MachineUnknown:      "MachineUnknown",
	tailcfg.MachineUnauthorized: "MachineUnauthorized",
	tailcfg.MachineAuthorized:   "MachineAuthorized",
	tailcfg.MachineInvalid:      "MachineInvalid",
}

func (n *vpnNode) run(jsCallbacks js.Value) {
	n.cbMu.Lock()
	n.callbacks = jsCallbacks
	n.hasCB = true
	n.cbMu.Unlock()

	n.callCB("notifyState", jsIPNState[ipn.NoState])

	n.lb.SetNotifyCallback(func(notify ipn.Notify) {
		defer func() {
			if r := recover(); r != nil {
				n.callCB("notifyPanicRecover", fmt.Sprint(r))
			}
		}()

		if notify.State != nil {
			n.callCB("notifyState", jsIPNState[*notify.State])
		}
		if notify.BrowseToURL != nil && *notify.BrowseToURL != "" {
			n.callCB("notifyBrowseToURL", *notify.BrowseToURL)
		}
		if notify.SelfChange != nil || notify.State != nil {
			n.emitNetMap()
		}
	})

	go func() {
		prefs := ipn.NewPrefs()
		prefs.ControlURL = n.controlURL
		prefs.Hostname = n.hostname
		prefs.WantRunning = true
		prefs.CorpDNS = true
		prefs.RouteAll = n.acceptSubs

		if err := n.lb.Start(ipn.Options{
			UpdatePrefs: prefs,
			AuthKey:     n.authKey,
		}); err != nil {
			n.emitLog(fmt.Sprintf("tailscale start error: %v", err))
		}
	}()
}

func (n *vpnNode) emitNetMap() {
	nm := n.lb.NetMapWithPeers()
	if nm == nil {
		return
	}

	lockedOut := nm.TKAEnabled && nm.SelfNode.KeySignature().Len() == 0
	if !lockedOut && nm.TKAEnabled {
		if st := n.lb.TailnetLockStatus(); st != nil && st.Enabled && !st.NodeKeySigned {
			lockedOut = true
		}
	}

	out := jsNetMap{
		Domain: nm.MagicDNSSuffix(),
		Self: jsNetMapSelfNode{
			jsNetMapNode: jsNetMapNode{
				Name:       nm.SelfName(),
				Addresses:  mapSliceView(nm.GetAddresses(), func(a netip.Prefix) string { return a.Addr().String() }),
				NodeKey:    nm.NodeKey.String(),
				MachineKey: nm.MachineKey.String(),
			},
			MachineStatus: jsMachineStatus[nm.GetMachineStatus()],
		},
		Peers: make([]jsNetMapPeerNode, 0, len(nm.Peers)),
		LockedOut: lockedOut,
	}

	for _, p := range nm.Peers {
		name := p.Name()
		if name == "" {
			name = p.Hostinfo().Hostname()
		}
		addrs := make([]string, 0, p.Addresses().Len())
		for _, ap := range p.Addresses().All() {
			addrs = append(addrs, ap.Addr().String())
		}
		routes := make([]string, 0)
		for _, r := range p.PrimaryRoutes().All() {
			if r.Addr().Is4() {
				routes = append(routes, r.String())
			}
		}
		out.Peers = append(out.Peers, jsNetMapPeerNode{
			jsNetMapNode: jsNetMapNode{
				Name:       name,
				Addresses:  addrs,
				MachineKey: p.Machine().String(),
				NodeKey:    p.Key().String(),
			},
			Online:              p.Online().Clone(),
			OS:                  p.Hostinfo().OS(),
			TailscaleSSHEnabled: p.Hostinfo().TailscaleSSHEnabled(),
			PrimaryRoutes:       routes,
		})
	}

	if b, err := json.Marshal(out); err == nil {
		n.callCB("notifyNetMap", string(b))
	}
}

func (n *vpnNode) emitVPNParams(params vpnconfig.ChromeOSParameters) {
	if b, err := json.Marshal(params); err == nil {
		n.callCB("notifyVPNParams", string(b))
	}
}

func (n *vpnNode) emitLog(msg string) {
	n.callCB("notifyLog", msg)
}

func (n *vpnNode) callCB(method string, arg any) {
	n.cbMu.RLock()
	has := n.hasCB
	cbs := n.callbacks
	n.cbMu.RUnlock()
	if !has {
		return
	}
	fn := cbs.Get(method)
	if fn.Type() == js.TypeFunction {
		cbs.Call(method, arg)
	}
}

// resolveDNSForDiagnostics builds a minimal Type-A DNS query and runs it through
// our exact MagicDNS + DoH proxy pipeline so users can verify DNS on any OS.
func (n *vpnNode) resolveDNSForDiagnostics(host string) js.Value {
	return makePromise(func() (any, error) {
		q, err := buildSimpleAQuery(host)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		src := netip.AddrPortFrom(netip.AddrFrom4([4]byte{100, 64, 0, 1}), 53000)
		resp := n.dnsProxy.Resolve(ctx, q, src)
		if len(resp) < 12 {
			return nil, fmt.Errorf("empty DNS response")
		}
		rcode := dnsproxy.DNSRCode(resp)
		ips := parseARecords(resp)
		out, _ := json.Marshal(map[string]any{
			"host":  host,
			"rcode": rcode,
			"ips":   ips,
		})
		return string(out), nil
	})
}

func (n *vpnNode) testFetch(rawURL string) js.Value {
	return makePromise(func() (any, error) {
		parsed, err := url.Parse(rawURL)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
			return nil, fmt.Errorf("only http:// and https:// URLs with a host are allowed")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		c := &http.Client{
			Transport: &http.Transport{
				DialContext: n.dialer.UserDial,
			},
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
		if err != nil {
			return nil, err
		}
		res, err := c.Do(req)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		out, _ := json.Marshal(map[string]any{
			"status":     res.StatusCode,
			"statusText": res.Status,
			"preview":    string(body),
		})
		return string(out), nil
	})
}

func buildSimpleAQuery(host string) ([]byte, error) {
	host = strings.Trim(strings.TrimSpace(host), ".")
	if host == "" {
		return nil, fmt.Errorf("empty hostname")
	}
	var buf bytes.Buffer
	// DNS Header: ID=0x1234, RD=1, QDCOUNT=1
	buf.Write([]byte{0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00})
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 {
			return nil, fmt.Errorf("invalid DNS label %q", label)
		}
		buf.WriteByte(byte(len(label)))
		buf.WriteString(label)
	}
	buf.WriteByte(0x00)
	// QTYPE=A (1), QCLASS=IN (1)
	buf.Write([]byte{0x00, 0x01, 0x00, 0x01})
	return buf.Bytes(), nil
}

func parseARecords(msg []byte) []string {
	if len(msg) < 12 {
		return nil
	}
	qdCount := int(binary.BigEndian.Uint16(msg[4:6]))
	anCount := int(binary.BigEndian.Uint16(msg[6:8]))
	off := 12

	skipName := func() bool {
		for off < len(msg) {
			l := int(msg[off])
			if l == 0 {
				off++
				return true
			}
			if l&0xc0 == 0xc0 {
				off += 2
				return off <= len(msg)
			}
			off += 1 + l
		}
		return false
	}

	for i := 0; i < qdCount; i++ {
		if !skipName() || off+4 > len(msg) {
			return nil
		}
		off += 4
	}

	var ips []string
	for i := 0; i < anCount; i++ {
		if !skipName() || off+10 > len(msg) {
			break
		}
		rtype := binary.BigEndian.Uint16(msg[off : off+2])
		rdlen := int(binary.BigEndian.Uint16(msg[off+8 : off+10]))
		off += 10
		if off+rdlen > len(msg) {
			break
		}
		if rtype == 1 && rdlen == 4 {
			var b [4]byte
			copy(b[:], msg[off:off+4])
			ips = append(ips, netip.AddrFrom4(b).String())
		}
		off += rdlen
	}
	return ips
}

type jsNetMap struct {
	Domain    string             `json:"domain"`
	Self      jsNetMapSelfNode   `json:"self"`
	Peers     []jsNetMapPeerNode `json:"peers"`
	LockedOut bool               `json:"lockedOut"`
}

type jsNetMapNode struct {
	Name       string   `json:"name"`
	Addresses  []string `json:"addresses"`
	MachineKey string   `json:"machineKey"`
	NodeKey    string   `json:"nodeKey"`
}

type jsNetMapSelfNode struct {
	jsNetMapNode
	MachineStatus string `json:"machineStatus"`
}

type jsNetMapPeerNode struct {
	jsNetMapNode
	Online              *bool    `json:"online,omitempty"`
	OS                  string   `json:"os,omitempty"`
	TailscaleSSHEnabled bool     `json:"tailscaleSSHEnabled"`
	PrimaryRoutes       []string `json:"primaryRoutes,omitempty"`
}

type jsStateStore struct {
	storage js.Value
}

func (s *jsStateStore) ReadState(id ipn.StateKey) ([]byte, error) {
	v := s.storage.Call("getState", string(id))
	if v.IsUndefined() || v.IsNull() || v.String() == "" {
		return nil, ipn.ErrStateNotExist
	}
	return hex.DecodeString(v.String())
}

func (s *jsStateStore) WriteState(id ipn.StateKey, bs []byte) error {
	s.storage.Call("setState", string(id), hex.EncodeToString(bs))
	return nil
}

func mapSliceView[T any, M any](a views.Slice[T], f func(T) M) []M {
	n := make([]M, a.Len())
	for i, v := range a.All() {
		n[i] = f(v)
	}
	return n
}

func makePromise(f func() (any, error)) js.Value {
	var handler js.Func
	handler = js.FuncOf(func(this js.Value, args []js.Value) any {
		resolve := args[0]
		reject := args[1]
		go func() {
			defer handler.Release()
			if res, err := f(); err == nil {
				resolve.Invoke(res)
			} else {
				reject.Invoke(err.Error())
			}
		}()
		return nil
	})
	return js.Global().Get("Promise").New(handler)
}
