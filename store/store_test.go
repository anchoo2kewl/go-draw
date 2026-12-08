package store

import (
	"encoding/json"
	"os"
	"strings"
	"sync"
	"testing"
)

// Saves of one drawing at the same time each use their own temporary file, so
// the stored drawing is always one whole save and no temporary file is left.
func TestFileStoreConcurrentSavesOfOneDrawing(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	errs := make(chan error, 32)
	for i := range 32 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			scene := `{"version":1,"elements":[{"id":"` + strings.Repeat("x", i*400+1) + `","type":"rect"}]}`
			errs <- fs.Save(&Drawing{ID: "board", Title: "t", Scene: json.RawMessage(scene)})
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	d, err := fs.Get("board")
	if err != nil {
		t.Fatal("stored drawing is not valid JSON:", err)
	}
	if !strings.Contains(string(d.Scene), `"rect"`) {
		t.Fatal(string(d.Scene))
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatal("temporary file left:", e.Name())
		}
	}
}
