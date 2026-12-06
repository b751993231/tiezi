package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const testToken = "test-token-123"

func startRelay(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(newHandler(newHub(), testToken))
	t.Cleanup(srv.Close)
	return srv
}

// testClient wraps a connection with a background reader: frames land in a
// channel so tests can assert "nothing arrives" with a plain select timeout
// (a gorilla read deadline would poison the connection for later reads).
type testClient struct {
	conn   *websocket.Conn
	frames chan envelope
}

func dial(t *testing.T, srv *httptest.Server, header http.Header) *testClient {
	t.Helper()
	url := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, resp, err := websocket.DefaultDialer.Dial(url, header)
	if err != nil {
		status := 0
		if resp != nil {
			status = resp.StatusCode
		}
		t.Fatalf("dial failed: %v (http status %d)", err, status)
	}
	c := &testClient{conn: conn, frames: make(chan envelope, 32)}
	go func() {
		for {
			var frame envelope
			if err := conn.ReadJSON(&frame); err != nil {
				return
			}
			c.frames <- frame
		}
	}()
	t.Cleanup(func() { _ = conn.Close() })
	return c
}

func dialAuthed(t *testing.T, srv *httptest.Server, deviceID string) *testClient {
	t.Helper()
	header := http.Header{}
	header.Set("Authorization", "Bearer "+testToken)
	c := dial(t, srv, header)
	if err := c.conn.WriteJSON(envelope{Type: "hello", DeviceID: deviceID}); err != nil {
		t.Fatalf("hello write: %v", err)
	}
	welcome := c.next(t, "welcome")
	if welcome.Type != "welcome" || welcome.DeviceID != deviceID {
		t.Fatalf("unexpected welcome: %+v", welcome)
	}
	return c
}

func (c *testClient) next(t *testing.T, what string) envelope {
	t.Helper()
	select {
	case frame := <-c.frames:
		return frame
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
		return envelope{}
	}
}

func (c *testClient) expectNone(t *testing.T, what string) {
	t.Helper()
	select {
	case frame := <-c.frames:
		t.Fatalf("expected no frame (%s), got %+v", what, frame)
	case <-time.After(400 * time.Millisecond):
	}
}

func (c *testClient) send(t *testing.T, kind, data string) {
	t.Helper()
	if err := c.conn.WriteJSON(envelope{Type: "msg", Kind: kind, Data: data}); err != nil {
		t.Fatalf("send %s: %v", kind, err)
	}
}

// Two devices exchange sealed-looking payloads both ways; payloads arrive
// byte-for-byte and never echo back to the sender.
func TestForwardingBothWays(t *testing.T) {
	srv := startRelay(t)
	a := dialAuthed(t, srv, "device-a")
	b := dialAuthed(t, srv, "device-b")

	sealed := "tze1:AAAABBBBCCCCdddd+/= sealed clipboard text"
	a.send(t, "clipboard", sealed)
	got := b.next(t, "clipboard frame")
	if got.Type != "msg" || got.Kind != "clipboard" || got.Data != sealed {
		t.Fatalf("b got altered frame: %+v", got)
	}
	a.expectNone(t, "sender must not receive its own frame")

	notice := `{"v":1,"kind":"webdav_changed","scope":"abc","device_id":"device-b","event_id":"3f6f8f52-0000-4000-8000-000000000000"}`
	b.send(t, "notice", notice)
	got = a.next(t, "notice frame")
	if got.Kind != "notice" || got.Data != notice {
		t.Fatalf("a got altered notice: %+v", got)
	}
}

// A wrong (or missing) token must not even get an upgrade.
func TestWrongTokenRejected(t *testing.T) {
	srv := startRelay(t)
	url := "ws" + strings.TrimPrefix(srv.URL, "http")
	header := http.Header{}
	header.Set("Authorization", "Bearer wrong-token")
	_, resp, err := websocket.DefaultDialer.Dial(url, header)
	if err == nil {
		t.Fatal("dial with wrong token unexpectedly succeeded")
	}
	if resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected HTTP 401, got %+v", resp)
	}
	_, resp, err = websocket.DefaultDialer.Dial(url, nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected HTTP 401 without token, got err=%v resp=%+v", err, resp)
	}
}

// Query-param auth (for clients that cannot set headers) works.
func TestQueryTokenAccepted(t *testing.T) {
	srv := startRelay(t)
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/?token=" + testToken
	conn, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatalf("query-token dial failed: %v", err)
	}
	defer func() { _ = conn.Close() }()
	c := &testClient{conn: conn, frames: make(chan envelope, 32)}
	go func() {
		for {
			var frame envelope
			if err := conn.ReadJSON(&frame); err != nil {
				return
			}
			c.frames <- frame
		}
	}()
	if err := conn.WriteJSON(envelope{Type: "hello", DeviceID: "device-q"}); err != nil {
		t.Fatalf("hello write: %v", err)
	}
	if welcome := c.next(t, "welcome"); welcome.Type != "welcome" {
		t.Fatalf("unexpected welcome: %+v", welcome)
	}
}

// Frames sent while the peer is offline are gone for good (no queueing):
// the peer that joins later receives nothing old, but the live path works.
func TestOfflineFramesAreDropped(t *testing.T) {
	srv := startRelay(t)
	a := dialAuthed(t, srv, "device-a")
	a.send(t, "clipboard", "tze1:lost")
	time.Sleep(100 * time.Millisecond) // let the relay process the drop

	b := dialAuthed(t, srv, "device-b")
	b.expectNone(t, "frame sent while offline must not be replayed")

	a.send(t, "clipboard", "tze1:live")
	if got := b.next(t, "live frame"); got.Data != "tze1:live" {
		t.Fatalf("unexpected live frame: %+v", got)
	}
}

// A connection that never says hello is dropped by the server.
func TestMissingHelloDropped(t *testing.T) {
	srv := startRelay(t)
	header := http.Header{}
	header.Set("Authorization", "Bearer "+testToken)
	url := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(url, header)
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetReadDeadline(time.Now().Add(helloTimeout + 3*time.Second))
	var frame envelope
	if err := conn.ReadJSON(&frame); err == nil {
		t.Fatalf("server kept a hello-less connection, got %+v", frame)
	}
}
