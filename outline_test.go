package draw

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/anchoo2kewl/go-draw/store"
)

const sampleScene = `{"version":1,"elements":[
 {"id":"user","type":"rect","x":0,"y":0,"w":100,"h":60,"text":"User"},
 {"id":"api","type":"rect","x":300,"y":0,"w":120,"h":60,"text":"API gateway","name":"gateway"},
 {"id":"a1","type":"arrow","x":104,"y":30,"x2":296,"y2":30,"text":"request"},
 {"id":"loose","type":"arrow","x":500,"y":500,"x2":600,"y2":600},
 {"id":"f1","type":"frame","name":"Shot 1","x":-40,"y":-40,"w":500,"h":160}
]}`

func newTestDraw(t *testing.T) *Draw {
	t.Helper()
	fs, err := store.NewFileStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	d, err := New(WithStore(fs))
	if err != nil {
		t.Fatal(err)
	}
	if err := d.store.Save(&store.Drawing{ID: "d1", Title: "Sample", Scene: json.RawMessage(sampleScene)}); err != nil {
		t.Fatal(err)
	}
	return d
}

func TestOutline(t *testing.T) {
	d := newTestDraw(t)
	rec := httptest.NewRecorder()
	d.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/draw/d1/outline", nil))
	if rec.Code != 200 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var o outline
	if err := json.Unmarshal(rec.Body.Bytes(), &o); err != nil {
		t.Fatal(err)
	}
	if len(o.Nodes) != 2 || o.Nodes[1].Label != "API gateway" || o.Nodes[1].Name != "gateway" {
		t.Fatalf("nodes: %+v", o.Nodes)
	}
	if len(o.Links) != 2 || o.Links[0].From != "user" || o.Links[0].To != "api" || o.Links[0].Label != "request" {
		t.Fatalf("links: %+v", o.Links)
	}
	if o.Links[1].From != "" || o.Links[1].To != "" {
		t.Fatalf("loose link should be unattached: %+v", o.Links[1])
	}
	if len(o.Frames) != 1 || o.Frames[0].Name != "Shot 1" || o.Frames[0].Box != [4]int{-40, -40, 500, 160} {
		t.Fatalf("frames: %+v", o.Frames)
	}
	// Frames don't count towards the drawing's bounds.
	if o.Bounds != [4]int{0, 0, 600, 600} {
		t.Fatalf("bounds: %v", o.Bounds)
	}
}

func TestExportSVGHidesFrames(t *testing.T) {
	d := newTestDraw(t)
	rec := httptest.NewRecorder()
	d.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/draw/d1/export.svg", nil))
	body := rec.Body.String()
	if strings.Contains(body, "stroke-dasharray=\"6,4\"") {
		t.Fatal("frame drawn in a default export")
	}
	// Without the frame the drawing starts at 0,0, so the viewBox is the content plus padding.
	if !strings.Contains(body, `viewBox="0 0 640 640"`) {
		t.Fatalf("viewBox includes the frame: %s", body[:120])
	}
	rec = httptest.NewRecorder()
	d.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/draw/d1/export.svg?frames=1", nil))
	if !strings.Contains(rec.Body.String(), "stroke-dasharray=\"6,4\"") {
		t.Fatal("frame missing with ?frames=1")
	}
}

func TestDataHasUpdatedAt(t *testing.T) {
	d := newTestDraw(t)
	rec := httptest.NewRecorder()
	d.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/draw/d1/data", nil))
	var m map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &m)
	if _, ok := m["updated_at"]; !ok {
		t.Fatalf("no updated_at: %s", rec.Body)
	}
}
