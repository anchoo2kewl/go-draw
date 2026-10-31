package draw

import (
	"encoding/json"
	"strings"
	"testing"
)

func sceneFrom(t *testing.T, js string) svgScene {
	t.Helper()
	var s svgScene
	if err := json.Unmarshal([]byte(js), &s); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestRectCornerRadius(t *testing.T) {
	// Without cornerRadius, "round" stays 15% of the short side (old drawings render as before).
	old := renderSceneSVG(sceneFrom(t, `{"elements":[{"id":"r","type":"rect","x":0,"y":0,"w":600,"h":400,"roundness":"round"}]}`), "")
	if !strings.Contains(old, `rx="60"`) {
		t.Fatalf("round rect without cornerRadius: want rx=60, got %s", old)
	}
	// An explicit radius in px, even on a big rect.
	px := renderSceneSVG(sceneFrom(t, `{"elements":[{"id":"r","type":"rect","x":0,"y":0,"w":600,"h":400,"roundness":"round","cornerRadius":12}]}`), "")
	if !strings.Contains(px, `rx="12"`) {
		t.Fatalf("cornerRadius 12: got %s", px)
	}
	// Capped at half the short side; 0 means square even when "round".
	capped := renderSceneSVG(sceneFrom(t, `{"elements":[{"id":"r","type":"rect","x":0,"y":0,"w":100,"h":40,"cornerRadius":99}]}`), "")
	if !strings.Contains(capped, `rx="20"`) {
		t.Fatalf("cornerRadius capped: got %s", capped)
	}
	sq := renderSceneSVG(sceneFrom(t, `{"elements":[{"id":"r","type":"rect","x":0,"y":0,"w":100,"h":40,"roundness":"round","cornerRadius":0}]}`), "")
	if !strings.Contains(sq, `rx="0"`) {
		t.Fatalf("cornerRadius 0: got %s", sq)
	}
}

func TestPolygonAndPath(t *testing.T) {
	svg := renderSceneSVG(sceneFrom(t, `{"elements":[
		{"id":"p","type":"polygon","pts":[{"x":0,"y":0},{"x":100,"y":0},{"x":50,"y":80}],"fillColor":"#fee2e2","strokeColor":"#f87171"},
		{"id":"q","type":"path","x":200,"y":0,"w":50,"h":50,"vw":100,"vh":100,"d":"M0 0 L100 0 L100 100 Z","fillColor":"#dbeafe"}]}`), "")
	if !strings.Contains(svg, `<polygon points="0,0 100,0 50,80" fill="#fee2e2"`) {
		t.Fatalf("polygon: %s", svg)
	}
	if !strings.Contains(svg, `d="M0 0 L100 0 L100 100 Z" transform="translate(200,0) scale(0.5,0.5)" fill="#dbeafe"`) {
		t.Fatalf("path: %s", svg)
	}
	// The bounding box covers both (polygon 0..100 × 0..80, path 200..250 × 0..50) plus 20 px padding.
	if !strings.Contains(svg, `width="290" height="120"`) {
		t.Fatalf("bbox: %s", svg[:120])
	}
}
