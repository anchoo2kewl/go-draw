package draw

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestEnsureElementIDsKeepsTheScene(t *testing.T) {
	out := ensureElementIDs(json.RawMessage(`{"version":1,"elements":[null,{"type":"rect","value":9007199254740993},{"id":"a"}],"metadata":{"author":"Alice"}}`))
	var scene struct {
		Version  int
		Metadata struct{ Author string }
		Elements []map[string]any
	}
	if err := json.Unmarshal(out, &scene); err != nil {
		t.Fatal(err)
	}
	if scene.Version != 1 || scene.Metadata.Author != "Alice" || len(scene.Elements) != 2 {
		t.Fatalf("lost a part of the scene: %s", out)
	}
	if id, _ := scene.Elements[0]["id"].(string); id == "" || scene.Elements[1]["id"] != "a" {
		t.Errorf("wrong IDs: %s", out)
	}
	if !strings.Contains(string(out), "9007199254740993") {
		t.Errorf("changed a large number: %s", out)
	}
	for _, raw := range []string{`null`, `[]`, `{"elements":null}`, `{"elements":{}}`} {
		if got := ensureElementIDs(json.RawMessage(raw)); string(got) != raw {
			t.Errorf("%s became %s", raw, got)
		}
	}
}
