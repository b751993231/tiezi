// TieZ relay: a deliberately dumb WebSocket fan-out for one user's devices.
//
// It replaces the MQTT broker in TieZ's realtime path. Devices authenticate
// with a single shared token, announce a device id, and every data frame one
// device sends is forwarded verbatim to the user's other online devices.
// Payloads are end-to-end sealed by the clients (see docs/E2E-ENCRYPTION.md);
// the relay never parses, stores, or logs message contents. Nothing is
// queued: a frame for an offline device is dropped, and the WebDAV sync
// layer is responsible for catching that device up later.
//
// Protocol: ../notes/relay-protocol.md
package main

import (
	"crypto/subtle"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	// Same ceiling the MQTT client used (MAX_MQTT_PACKET in the desktop app).
	maxFrameBytes = 1024 * 1024
	// Frames buffered per connection before it is treated as a slow
	// consumer and dropped (protocol §5).
	sendBufferFrames = 16
	helloTimeout     = 5 * time.Second
	pongWait         = 60 * time.Second
	pingPeriod       = 25 * time.Second
	writeWait        = 5 * time.Second
)

// envelope is only inspected for routing; Data is forwarded byte-for-byte.
type envelope struct {
	Type     string `json:"type"`
	DeviceID string `json:"device_id,omitempty"`
	Kind     string `json:"kind,omitempty"`
	Data     string `json:"data,omitempty"`
}

type client struct {
	hub      *hub
	conn     *websocket.Conn
	deviceID string
	send     chan []byte
	done     chan struct{}
	once     sync.Once
}

func (c *client) close() {
	c.once.Do(func() {
		close(c.done)
		_ = c.conn.Close()
	})
}

func (c *client) writePump() {
	ticker := time.NewTicker(pingPeriod)
	defer func() {
		ticker.Stop()
		c.close()
	}()
	for {
		select {
		case frame, ok := <-c.send:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if !ok {
				_ = c.conn.WriteMessage(websocket.CloseMessage, nil)
				return
			}
			if err := c.conn.WriteMessage(websocket.TextMessage, frame); err != nil {
				return
			}
		case <-ticker.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		case <-c.done:
			return
		}
	}
}

func (c *client) readPump() {
	defer func() {
		c.hub.unregister(c)
		c.close()
	}()
	c.conn.SetReadLimit(maxFrameBytes)
	// The first frame must be a hello announcing the device id.
	_ = c.conn.SetReadDeadline(time.Now().Add(helloTimeout))
	c.conn.SetPongHandler(func(string) error {
		return c.conn.SetReadDeadline(time.Now().Add(pongWait))
	})
	_, raw, err := c.conn.ReadMessage()
	if err != nil {
		return
	}
	var hello envelope
	if json.Unmarshal(raw, &hello) != nil || hello.Type != "hello" ||
		hello.DeviceID == "" || len(hello.DeviceID) > 128 {
		log.Printf("relay: connection from %s dropped: no valid hello", c.conn.RemoteAddr())
		return
	}
	c.deviceID = hello.DeviceID
	_ = c.conn.SetReadDeadline(time.Now().Add(pongWait))
	c.hub.register(c)
	welcome, _ := json.Marshal(envelope{Type: "welcome", DeviceID: c.deviceID})
	select {
	case c.send <- welcome:
	default:
		return
	}
	go c.writePump()
	for {
		_, raw, err := c.conn.ReadMessage()
		if err != nil {
			return
		}
		var frame envelope
		if json.Unmarshal(raw, &frame) != nil || frame.Type != "msg" {
			continue // Not a data frame; ignore, never forward.
		}
		c.hub.broadcast(c, raw)
	}
}

type hub struct {
	mu      sync.Mutex
	clients map[string]*client
}

func newHub() *hub {
	return &hub{clients: make(map[string]*client)}
}

func (h *hub) register(c *client) {
	h.mu.Lock()
	old := h.clients[c.deviceID]
	h.clients[c.deviceID] = c
	h.mu.Unlock()
	if old != nil && old != c {
		// One session per device id: a reconnect replaces the stale socket.
		log.Printf("relay: device %s reconnected, dropping previous connection", c.deviceID)
		old.close()
	}
	log.Printf("relay: device %s connected (%s)", c.deviceID, c.conn.RemoteAddr())
}

func (h *hub) unregister(c *client) {
	h.mu.Lock()
	if h.clients[c.deviceID] == c {
		delete(h.clients, c.deviceID)
	}
	h.mu.Unlock()
	if c.deviceID != "" {
		log.Printf("relay: device %s disconnected", c.deviceID)
	}
}

// broadcast forwards raw verbatim to every other online device. A device
// whose send buffer is full is dropped instead of blocking the others.
func (h *hub) broadcast(from *client, raw []byte) {
	h.mu.Lock()
	targets := make([]*client, 0, len(h.clients))
	for _, c := range h.clients {
		if c != from {
			targets = append(targets, c)
		}
	}
	h.mu.Unlock()
	for _, c := range targets {
		select {
		case c.send <- raw:
		default:
			log.Printf("relay: device %s too slow, dropping it", c.deviceID)
			h.unregister(c)
			c.close()
		}
	}
}

func authorized(token, presented string) bool {
	if token == "" || presented == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(token), []byte(presented)) == 1
}

func newHandler(h *hub, token string) http.Handler {
	upgrader := websocket.Upgrader{
		ReadBufferSize:  4096,
		WriteBufferSize: 4096,
		// The token is the authentication; origin checks add nothing for
		// non-browser clients and the desktop app is one.
		CheckOrigin: func(*http.Request) bool { return true },
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		presented := r.URL.Query().Get("token")
		if header := r.Header.Get("Authorization"); len(header) > 7 && header[:7] == "Bearer " {
			presented = header[7:]
		}
		if !authorized(token, presented) {
			log.Printf("relay: auth failed from %s", r.RemoteAddr)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		c := &client{
			hub:  h,
			conn: conn,
			send: make(chan []byte, sendBufferFrames),
			done: make(chan struct{}),
		}
		go c.readPump()
	})
	return mux
}

func main() {
	addr := flag.String("addr", ":8765", "listen address")
	token := flag.String("token", "", "shared device token (or env TIEZ_RELAY_TOKEN)")
	certFile := flag.String("cert", "", "TLS certificate file (optional; otherwise plain ws, e.g. behind a reverse proxy)")
	keyFile := flag.String("key", "", "TLS key file (required with -cert)")
	flag.Parse()

	tok := *token
	if tok == "" {
		tok = os.Getenv("TIEZ_RELAY_TOKEN")
	}
	if tok == "" {
		log.Fatal("relay: no token given (-token flag or TIEZ_RELAY_TOKEN env)")
	}

	server := &http.Server{
		Addr:              *addr,
		Handler:           newHandler(newHub(), tok),
		ReadHeaderTimeout: 10 * time.Second,
	}
	if *certFile != "" {
		log.Printf("relay: listening on %s (wss)", *addr)
		log.Fatal(server.ListenAndServeTLS(*certFile, *keyFile))
	}
	log.Printf("relay: listening on %s (ws)", *addr)
	log.Fatal(server.ListenAndServe())
}
