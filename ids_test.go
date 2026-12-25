package draw

import (
	"encoding/json"
	"testing"
)

func TestEnsureElementIDsKeepsTheScene(t *testing.T) {
	out := ensureElementIDs(json.RawMessage(`{"version":1,"elements":[null,{"type":"rect"},{"id":"a"}],"metadata":{"author":"Alice"}}`))
	var scene struct {
		Version  int
		Metadata struct{ Author string }
		Elements []map[string]any
	}
	if err := json.Unmarshal(out, &scene); err != nil {
		t.Fatal(err)
	}
	if scene.Version != 1 || scene.Metadata.Author != "Alice" || len(scene.Elements) != 3 {
		t.Errorf("lost a part of the scene: %s", out)
	}
	if id, _ := scene.Elements[1]["id"].(string); id == "" || scene.Elements[2]["id"] != "a" {
		t.Errorf("wrong IDs: %s", out)
	}
	for _, raw := range []string{`null`, `[]`, `{"elements":null}`, `{"elements":{}}`} {
		if got := ensureElementIDs(json.RawMessage(raw)); string(got) != raw {
			t.Errorf("%s became %s", raw, got)
		}
	}
}
