package app

import (
	"encoding/json"
	"fmt"
	"testing"
)

// loadStartup parses what the page would receive at startup.
func loadStartup(t *testing.T, s *Session) startupState {
	t.Helper()
	raw, err := s.Load()
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	var state startupState
	if err := json.Unmarshal([]byte(raw), &state); err != nil {
		t.Fatalf("startup JSON: %v\n%s", err, raw)
	}
	return state
}

func TestHistoryImportsLegacySession(t *testing.T) {
	s := newSessionAt(t.TempDir())
	legacy := fmt.Sprintf(`{
		"version": 1,
		"active": 0,
		"tabs": [{"kind":"html","title":"Tab","url":"https://example.com/tab","source":"web",
			"split":true,"splitWidth":440,"zoom":1,
			"results":[{"id":1,"kind":"translate","sourceText":"hello","content":"你好","status":"done"}]}],
		"recent": [
			{"kind":"html","title":"Newer","url":"https://example.com/new","source":"web",
			 "updatedAt":%d,"results":[{"id":2,"kind":"ask","sourceText":"q","content":"a","status":"done"}]},
			{"kind":"html","title":"Older","url":"https://example.com/old","source":"web",
			 "updatedAt":%d,"results":[{"id":3,"kind":"note","sourceText":"s","content":"remark","status":"done"}]}
		],
		"favorites": [{"kind":"html","title":"Kept","url":"https://example.com/kept","source":"web",
			"favoritedAt":5000,"tags":["AI","  ai ","论文"],"results":[{"id":4,"kind":"translate","sourceText":"x","content":"y","status":"done"}]}]
	}`, 2000, 1000)
	if err := s.Save(legacy); err != nil {
		t.Fatalf("import: %v", err)
	}
	state := loadStartup(t, s)

	if len(state.Tabs) != 1 || len(state.Tabs[0].Results) != 1 || state.Tabs[0].Results[0].Content != "你好" {
		t.Fatalf("tab results were not restored: %+v", state.Tabs)
	}
	// Open tabs also appear in the history, as the old session did; the
	// entries that were closed keep their own order below them.
	if len(state.Recent) != 3 || state.Recent[0].Title != "Tab" || state.Recent[1].Title != "Newer" || state.Recent[2].Title != "Older" {
		t.Fatalf("recent order/count wrong: %+v", state.Recent)
	}
	if state.Recent[1].ResultCount != 1 {
		t.Fatalf("recent result count wrong: %+v", state.Recent[1])
	}
	if len(state.Favorites) != 1 || state.Favorites[0].Title != "Kept" || state.Favorites[0].ResultCount != 1 {
		t.Fatalf("favorite not restored: %+v", state.Favorites)
	}
	if got := state.Favorites[0].Tags; len(got) != 2 || got[0] != "AI" || got[1] != "论文" {
		t.Fatalf("tags not normalized: %v", got)
	}
	if state.NextResultID != 5 {
		t.Fatalf("next result id = %d, want 5", state.NextResultID)
	}
}

func TestHistorySavesAndOpensDocument(t *testing.T) {
	s := newSessionAt(t.TempDir())
	if err := s.Save(emptySessionJSON); err != nil {
		t.Fatalf("clear: %v", err)
	}
	doc := `{"kind":"html","title":"Doc","url":"https://example.com/a","source":"web",
		"split":true,"splitWidth":500,"zoom":1.25,
		"results":[{"id":7,"kind":"ask","sourceText":"source","content":"answer","status":"done"}]}`
	if err := s.SaveDocument(doc); err != nil {
		t.Fatalf("save document: %v", err)
	}
	opened, err := s.Open("html", "https://example.com/a")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	var tab storedTab
	if err := json.Unmarshal([]byte(opened), &tab); err != nil {
		t.Fatalf("open JSON: %v", err)
	}
	if len(tab.Results) != 1 || tab.Results[0].Content != "answer" || tab.SplitWidth != 500 || tab.Zoom != 1.25 {
		t.Fatalf("opened document lost state: %+v", tab)
	}
	if state := loadStartup(t, s); len(state.Recent) != 1 || state.Recent[0].ResultCount != 1 {
		t.Fatalf("saved document missing from history: %+v", state.Recent)
	}
}

// TestHistoryKeepsResultImages keeps the pictures a whole-body translation
// carries at its markers, so the reopened result can draw them again.
func TestHistoryKeepsResultImages(t *testing.T) {
	s := newSessionAt(t.TempDir())
	if err := s.Save(emptySessionJSON); err != nil {
		t.Fatalf("clear: %v", err)
	}
	doc := `{"kind":"html","title":"Doc","url":"https://example.com/pic","source":"web",
		"split":true,"splitWidth":500,"zoom":1,
		"results":[{"id":1,"kind":"translate","sourceText":"body","sourceMarkup":"甲 %%LP-IMG-1%% 乙 %%LP-IMG-2%%",
			"images":[{"kind":"img","src":"pic.png","base":"https://example.com/","alt":"A"},
				{"kind":"svg","src":"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"}],
			"content":"甲 %%LP-IMG-1%% 乙 %%LP-IMG-2%%","status":"done","scope":"document"}]}`
	if err := s.SaveDocument(doc); err != nil {
		t.Fatalf("save document: %v", err)
	}
	opened, err := s.Open("html", "https://example.com/pic")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	var tab storedTab
	if err := json.Unmarshal([]byte(opened), &tab); err != nil {
		t.Fatalf("open JSON: %v", err)
	}
	if len(tab.Results) != 1 {
		t.Fatalf("results = %+v, want one", tab.Results)
	}
	images := tab.Results[0].Images
	if len(images) != 2 {
		t.Fatalf("images = %+v, want two", images)
	}
	if images[0].Kind != "img" || images[0].Src != "pic.png" || images[0].Base != "https://example.com/" || images[0].Alt != "A" {
		t.Fatalf("first image lost state: %+v", images[0])
	}
	if images[1].Kind != "svg" || images[1].Src != `<svg xmlns="http://www.w3.org/2000/svg"></svg>` {
		t.Fatalf("second image lost state: %+v", images[1])
	}
}

func TestHistoryTouchMovesDocumentUp(t *testing.T) {
	s := newSessionAt(t.TempDir())
	if err := s.Save(emptySessionJSON); err != nil {
		t.Fatalf("clear: %v", err)
	}
	first := `{"kind":"html","title":"First","url":"https://example.com/1","source":"web","split":true,"splitWidth":440,"zoom":1,"results":[]}`
	second := `{"kind":"html","title":"Second","url":"https://example.com/2","source":"web","split":true,"splitWidth":440,"zoom":1,"results":[]}`
	if err := s.SaveDocument(first); err != nil {
		t.Fatalf("save first: %v", err)
	}
	if err := s.SaveDocument(second); err != nil {
		t.Fatalf("save second: %v", err)
	}
	// Without a touch, saving a layout change must not reorder the history.
	if err := s.SaveDocument(first); err != nil {
		t.Fatalf("re-save first: %v", err)
	}
	if state := loadStartup(t, s); state.Recent[0].Title != "Second" {
		t.Fatalf("save reordered history: %+v", state.Recent)
	}
	if err := s.TouchDocument(first); err != nil {
		t.Fatalf("touch first: %v", err)
	}
	if state := loadStartup(t, s); state.Recent[0].Title != "First" {
		t.Fatalf("touch did not move the document up: %+v", state.Recent)
	}
}

func TestHistoryForgetKeepsFavoriteResults(t *testing.T) {
	s := newSessionAt(t.TempDir())
	if err := s.Save(emptySessionJSON); err != nil {
		t.Fatalf("clear: %v", err)
	}
	doc := `{"kind":"html","title":"Doc","url":"https://example.com/kept","source":"web","split":true,
		"splitWidth":440,"zoom":1,"results":[{"id":9,"kind":"translate","sourceText":"s","content":"c","status":"done"}]}`
	if err := s.TouchDocument(doc); err != nil {
		t.Fatalf("save: %v", err)
	}
	if err := s.AddFavorite("html", "https://example.com/kept", `["AI"]`); err != nil {
		t.Fatalf("favorite: %v", err)
	}
	if err := s.Forget("html", "https://example.com/kept"); err != nil {
		t.Fatalf("forget: %v", err)
	}
	state := loadStartup(t, s)
	if len(state.Recent) != 0 {
		t.Fatalf("forgotten document still in history: %+v", state.Recent)
	}
	if len(state.Favorites) != 1 || state.Favorites[0].ResultCount != 1 {
		t.Fatalf("favorite lost its results: %+v", state.Favorites)
	}
	if err := s.RemoveFavorite("html", "https://example.com/kept"); err != nil {
		t.Fatalf("remove favorite: %v", err)
	}
	if _, ok, _ := s.docID("html", "https://example.com/kept"); ok {
		t.Fatal("document survived removal from both history and anthology")
	}
}

func TestHistorySettlesInterruptedStream(t *testing.T) {
	s := newSessionAt(t.TempDir())
	if err := s.Save(emptySessionJSON); err != nil {
		t.Fatalf("clear: %v", err)
	}
	doc := `{"kind":"html","title":"Doc","url":"https://example.com/stream","source":"web","split":true,
		"splitWidth":440,"zoom":1,"results":[{"id":1,"kind":"ask","sourceText":"q","content":"half",
		"status":"streaming","turns":[{"prompt":"more","content":"part","status":"streaming"}]}]}`
	if err := s.SaveDocument(doc); err != nil {
		t.Fatalf("save: %v", err)
	}
	opened, err := s.Open("html", "https://example.com/stream")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	var tab storedTab
	if err := json.Unmarshal([]byte(opened), &tab); err != nil {
		t.Fatalf("open JSON: %v", err)
	}
	if len(tab.Results) != 1 || tab.Results[0].Status != "done" || tab.Results[0].Turns[0].Status != "done" {
		t.Fatalf("interrupted stream not settled: %+v", tab.Results)
	}
}

func TestHistoryOpenTabsLayout(t *testing.T) {
	s := newSessionAt(t.TempDir())
	if err := s.Save(emptySessionJSON); err != nil {
		t.Fatalf("clear: %v", err)
	}
	for _, name := range []string{"a", "b"} {
		doc := fmt.Sprintf(`{"kind":"html","title":%q,"url":"https://example.com/%s","source":"web","split":true,"splitWidth":440,"zoom":1,"results":[]}`, name, name)
		if err := s.SaveDocument(doc); err != nil {
			t.Fatalf("save %s: %v", name, err)
		}
	}
	if err := s.SaveOpenTabs(`{"tabs":[{"kind":"html","url":"https://example.com/b"},{"kind":"html","url":"https://example.com/a"}],"active":1}`); err != nil {
		t.Fatalf("save tabs: %v", err)
	}
	state := loadStartup(t, s)
	if len(state.Tabs) != 2 || state.Tabs[0].Title != "b" || state.Tabs[1].Title != "a" || state.Active != 1 {
		t.Fatalf("open tabs not restored: %+v active=%d", state.Tabs, state.Active)
	}
}

const emptySessionJSON = `{"version":1,"tabs":[],"active":0}`
