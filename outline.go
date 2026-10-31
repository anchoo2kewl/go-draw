package draw

// Compact outline of a drawing for tools that reason about it (for example a
// video tool deciding where to point its camera), without the full scene's
// styling and point lists.
//
// Endpoint:
//
//	GET /draw/{id}/outline
//
// Response:
//
//	{"id", "title", "updated_at",
//	 "nodes":  [{"id", "type", "label", "name", "box": [x, y, w, h]}],
//	 "links":  [{"id", "from", "to", "label"}],
//	 "frames": [{"id", "name", "box": [x, y, w, h]}],
//	 "bounds": [x, y, w, h]}
//
// Boxes are rounded to whole units. A link's from/to are the nodes its ends
// touch (within a small tolerance), or empty when an end is loose.

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"sort"

	"github.com/anchoo2kewl/go-draw/store"
)

type outlineNode struct {
	ID    string `json:"id"`
	Type  string `json:"type"`
	Label string `json:"label,omitempty"`
	Name  string `json:"name,omitempty"`
	Box   [4]int `json:"box"`
}

type outlineLink struct {
	ID    string `json:"id"`
	From  string `json:"from,omitempty"`
	To    string `json:"to,omitempty"`
	Label string `json:"label,omitempty"`
}

type outlineFrame struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Box  [4]int `json:"box"`
}

type outline struct {
	ID        string         `json:"id"`
	Title     string         `json:"title"`
	UpdatedAt string         `json:"updated_at"`
	Nodes     []outlineNode  `json:"nodes"`
	Links     []outlineLink  `json:"links"`
	Frames    []outlineFrame `json:"frames"`
	Bounds    [4]int         `json:"bounds"`
}

// outlineElement adds the optional `name` field to the export element.
type outlineElement struct {
	svgElement
	Name string `json:"name,omitempty"`
}

func (d *Draw) handleOutline(w http.ResponseWriter, r *http.Request, id string) {
	drawing, err := d.store.Get(id)
	if errors.Is(err, store.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		http.Error(w, "storage error", http.StatusInternalServerError)
		return
	}
	var scene struct {
		Elements []json.RawMessage `json:"elements"`
	}
	if len(drawing.Scene) > 0 {
		if err := json.Unmarshal(drawing.Scene, &scene); err != nil {
			http.Error(w, "invalid scene data", http.StatusInternalServerError)
			return
		}
	}
	els := make([]outlineElement, 0, len(scene.Elements))
	for _, raw := range scene.Elements {
		var e outlineElement
		if json.Unmarshal(raw, &e.svgElement) != nil {
			continue
		}
		var n struct {
			Name string `json:"name"`
		}
		_ = json.Unmarshal(raw, &n)
		e.Name = n.Name
		els = append(els, e)
	}
	o := buildOutline(els)
	o.ID, o.Title = drawing.ID, drawing.Title
	o.UpdatedAt = drawing.UpdatedAt.UTC().Format("2006-01-02T15:04:05Z")
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-cache")
	json.NewEncoder(w).Encode(o)
}

func roundBox(x, y, w, h float64) [4]int {
	return [4]int{int(math.Round(x)), int(math.Round(y)), int(math.Round(w)), int(math.Round(h))}
}

func buildOutline(els []outlineElement) outline {
	o := outline{Nodes: []outlineNode{}, Links: []outlineLink{}, Frames: []outlineFrame{}}
	minX, minY := math.Inf(1), math.Inf(1)
	maxX, maxY := math.Inf(-1), math.Inf(-1)
	type shape struct {
		id         string
		x, y, w, h float64
	}
	var shapes []shape
	for _, e := range els {
		x, y, bw, bh := elementBBox(e.svgElement)
		if e.Type != "frame" {
			minX, minY = math.Min(minX, x), math.Min(minY, y)
			maxX, maxY = math.Max(maxX, x+bw), math.Max(maxY, y+bh)
		}
		switch e.Type {
		case "frame":
			name := e.Name
			if name == "" {
				name = e.Text
			}
			o.Frames = append(o.Frames, outlineFrame{ID: e.ID, Name: name, Box: roundBox(x, y, bw, bh)})
		case "line", "arrow":
			// Links are resolved below, once every shape is known.
		default:
			o.Nodes = append(o.Nodes, outlineNode{ID: e.ID, Type: e.Type, Label: e.Text, Name: e.Name, Box: roundBox(x, y, bw, bh)})
			if e.Type == "rect" || e.Type == "diamond" || e.Type == "ellipse" || e.Type == "image" || e.Type == "text" {
				shapes = append(shapes, shape{e.ID, x, y, bw, bh})
			}
		}
	}
	// The shape whose box an end point touches (or is closest to, within tol).
	const tol = 24.0
	touch := func(px, py float64) string {
		best, bestD := "", math.Inf(1)
		for _, s := range shapes {
			dx := math.Max(0, math.Max(s.x-px, px-(s.x+s.w)))
			dy := math.Max(0, math.Max(s.y-py, py-(s.y+s.h)))
			if d := math.Hypot(dx, dy); d <= tol && d < bestD {
				best, bestD = s.id, d
			}
		}
		return best
	}
	for _, e := range els {
		if e.Type != "line" && e.Type != "arrow" {
			continue
		}
		sx, sy, ex, ey := e.X, e.Y, e.X2, e.Y2
		if len(e.Pts) > 1 {
			sx, sy = e.Pts[0].X, e.Pts[0].Y
			ex, ey = e.Pts[len(e.Pts)-1].X, e.Pts[len(e.Pts)-1].Y
		}
		o.Links = append(o.Links, outlineLink{ID: e.ID, From: touch(sx, sy), To: touch(ex, ey), Label: e.Text})
	}
	sort.SliceStable(o.Frames, func(i, j int) bool { return o.Frames[i].Name < o.Frames[j].Name })
	if !math.IsInf(minX, 1) {
		o.Bounds = roundBox(minX, minY, maxX-minX, maxY-minY)
	}
	return o
}
