package main

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/websocket"
)

func dialRoom(t *testing.T, url string) *websocket.Conn {
	t.Helper()
	ws, err := websocket.Dial("ws"+strings.TrimPrefix(url, "http")+"/ws/room", "", url)
	if err != nil {
		t.Fatal(err)
	}
	return ws
}

// A peer leaves while another peer keeps sending. The leaving peer must be
// out of the room before its channel closes, or a broadcast panics the server.
func TestCollabPeerLeavesWhileOthersSend(t *testing.T) {
	srv := httptest.NewServer(NewCollabServer().Handler())
	defer srv.Close()
	sender := dialRoom(t, srv.URL)
	defer sender.Close()
	stop := make(chan struct{})
	defer close(stop) // stops the sender even when the test fails early
	go func() {       // drain the sender's incoming messages
		var m string
		for websocket.Message.Receive(sender, &m) == nil {
		}
	}()
	go func() {
		for {
			select {
			case <-stop:
				return
			default:
				_ = websocket.Message.Send(sender, `{"type":"element_update","payload":"x"}`)
			}
		}
	}()
	for range 100 {
		peer := dialRoom(t, srv.URL)
		var m string
		_ = peer.SetReadDeadline(time.Now().Add(2 * time.Second))
		if err := websocket.Message.Receive(peer, &m); err != nil || !strings.Contains(m, "welcome") {
			t.Fatal(m, err)
		}
		peer.Close()
	}
	// The relay still works after the churn.
	last := dialRoom(t, srv.URL)
	defer last.Close()
	var m string
	_ = last.SetReadDeadline(time.Now().Add(2 * time.Second))
	if err := websocket.Message.Receive(last, &m); err != nil || !strings.Contains(m, "welcome") {
		t.Fatal(m, err)
	}
}
