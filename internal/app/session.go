package app

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	_ "modernc.org/sqlite"
)

// sessionLimit bounds a legacy session payload. The SQLite store keeps one
// row per document, so no single write is ever this large again; the bound
// stays only for importing an old session.json.
const sessionLimit = 16 << 20

// historyRecentLimit is how many recently read documents the startup payload
// carries. The full history stays in SQLite: the page asks for a document's
// row only when it opens one.
const historyRecentLimit = 200

// maxFavoriteTags mirrors the page's own bound.
const maxFavoriteTags = 16

// guideURL is app help, not a document: it never enters the history.
const guideURL = "lamplight://usage-guide"

// Session stores the reader's documents, their results and the anthology in
// SQLite, one row per document. The page asks for the open tabs and the
// latest history at startup, loads a document's results when it opens one,
// and writes a document back as it changes, so memory follows what is open
// rather than the whole history.
type Session struct {
	mu   sync.Mutex
	once sync.Once
	dir  string
	path string
	db   *sql.DB
	err  error
}

func newSession() *Session { return &Session{} }

// newSessionAt is for tests: it keeps the store in dir instead of the user's
// data directory.
func newSessionAt(dir string) *Session { return &Session{dir: dir} }

// Load returns the startup payload: the open tabs with their results, the
// latest history as metadata, the anthology, and the next result id.
func (s *Session) Load() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return "", err
	}
	state, err := s.loadLocked()
	if err != nil {
		return "", err
	}
	data, err := json.Marshal(state)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// Save imports a legacy session.json payload, replacing everything stored.
// The page no longer calls it; it stays for migrating a session written by an
// older build and for tests that seed a starting state.
func (s *Session) Save(data string) error {
	if len(data) > sessionLimit {
		return errors.New("会话数据过大")
	}
	if !json.Valid([]byte(data)) {
		return errors.New("会话数据不是合法 JSON")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return err
	}
	if err := s.importLocked(data); err != nil {
		return err
	}
	s.markLegacyMigrated()
	return nil
}

// Open returns one document with its results, for a history entry or an
// anthology item the page is about to open.
func (s *Session) Open(kind, url string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return "", err
	}
	id, ok, err := s.docID(kind, url)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", fmt.Errorf("找不到文档: %s", url)
	}
	tab, err := s.loadTab(id)
	if err != nil {
		return "", err
	}
	data, err := json.Marshal(tab)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// SaveDocument stores a document's metadata and its results, without making
// it newer in the history: layout and streamed answers change often, and
// only a real read may move a document up the list.
func (s *Session) SaveDocument(data string) error {
	var tab storedTab
	if err := json.Unmarshal([]byte(data), &tab); err != nil {
		return fmt.Errorf("文档数据不是合法 JSON: %w", err)
	}
	if tab.Kind != "html" && tab.Kind != "pdf" || tab.URL == "" {
		return errors.New("文档缺少类型或地址")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return err
	}
	return s.saveDocumentLocked(tab, false)
}

// TouchDocument stores a document and marks it as read just now, moving it to
// the top of the history.
func (s *Session) TouchDocument(data string) error {
	var tab storedTab
	if err := json.Unmarshal([]byte(data), &tab); err != nil {
		return fmt.Errorf("文档数据不是合法 JSON: %w", err)
	}
	if tab.Kind != "html" && tab.Kind != "pdf" || tab.URL == "" {
		return errors.New("文档缺少类型或地址")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return err
	}
	return s.saveDocumentLocked(tab, true)
}

// Forget takes a document out of the history. A document kept in the
// anthology stays, with its results, so opening it later still works.
func (s *Session) Forget(kind, url string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return err
	}
	id, ok, err := s.docID(kind, url)
	if err != nil || !ok {
		return err
	}
	var favorite int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM favorites WHERE doc_id = ?`, id).Scan(&favorite); err != nil {
		return err
	}
	if favorite > 0 {
		_, err = s.db.Exec(`UPDATE docs SET in_history = 0 WHERE id = ?`, id)
		return err
	}
	_, err = s.db.Exec(`DELETE FROM docs WHERE id = ?`, id)
	return err
}

// SaveOpenTabs records the tab order and the active tab. It is metadata only:
// each tab's document and results are saved separately.
func (s *Session) SaveOpenTabs(data string) error {
	var layout struct {
		Tabs []struct {
			Kind string `json:"kind"`
			URL  string `json:"url"`
		} `json:"tabs"`
		Active int `json:"active"`
	}
	if err := json.Unmarshal([]byte(data), &layout); err != nil {
		return fmt.Errorf("标签页数据不是合法 JSON: %w", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM open_tabs`); err != nil {
		return err
	}
	ord := 0
	for _, tab := range layout.Tabs {
		id, ok, err := docIDWith(tx, kindOf(tab.Kind), tab.URL)
		if err != nil {
			return err
		}
		if !ok {
			continue
		}
		if _, err := tx.Exec(`INSERT INTO open_tabs(ord, doc_id) VALUES (?, ?)`, ord, id); err != nil {
			return err
		}
		ord++
	}
	if _, err := tx.Exec(`INSERT INTO app_state(key, value) VALUES ('active', ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		fmt.Sprintf("%d", layout.Active)); err != nil {
		return err
	}
	return tx.Commit()
}

// AddFavorite collects a document, replacing any labels it already had.
func (s *Session) AddFavorite(kind, url, tagsJSON string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return err
	}
	id, ok, err := s.docID(kind, url)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("找不到文档: %s", url)
	}
	now := time.Now().UnixMilli()
	var latest int64
	if err := s.db.QueryRow(`SELECT COALESCE(MAX(favorited_at), 0) FROM favorites`).Scan(&latest); err != nil {
		return err
	}
	if now <= latest {
		now = latest + 1
	}
	if _, err := s.db.Exec(`INSERT INTO favorites(doc_id, favorited_at) VALUES (?, ?)
		ON CONFLICT(doc_id) DO UPDATE SET favorited_at = excluded.favorited_at`, id, now); err != nil {
		return err
	}
	if _, err := s.db.Exec(`UPDATE docs SET in_history = 1 WHERE id = ?`, id); err != nil {
		return err
	}
	return s.setTagsLocked(id, tagsJSON)
}

// SetFavoriteTags replaces the labels of a collected document.
func (s *Session) SetFavoriteTags(kind, url, tagsJSON string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return err
	}
	id, ok, err := s.docID(kind, url)
	if err != nil || !ok {
		if err != nil {
			return err
		}
		return fmt.Errorf("找不到文档: %s", url)
	}
	return s.setTagsLocked(id, tagsJSON)
}

// RemoveFavorite takes a document out of the anthology. A document no longer
// in the history either is deleted, results and all.
func (s *Session) RemoveFavorite(kind, url string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return err
	}
	id, ok, err := s.docID(kind, url)
	if err != nil || !ok {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM favorites WHERE doc_id = ?`, id); err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM favorite_tags WHERE doc_id = ?`, id); err != nil {
		return err
	}
	var inHistory int
	if err := s.db.QueryRow(`SELECT in_history FROM docs WHERE id = ?`, id).Scan(&inHistory); err != nil {
		return nil
	}
	if inHistory == 0 {
		_, err = s.db.Exec(`DELETE FROM docs WHERE id = ?`, id)
	}
	return err
}

// ---- storage ----

func (s *Session) init() error {
	s.once.Do(func() {
		dir := s.dir
		if dir == "" {
			d, err := mygo.App.Path(mygo.PathUserData)
			if err != nil {
				s.err = err
				return
			}
			dir = d
		}
		s.dir = dir
		s.path = filepath.Join(dir, "history.db")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			s.err = err
			return
		}
		db, err := sql.Open("sqlite", s.path)
		if err != nil {
			s.err = err
			return
		}
		// One writer keeps SQLite free of busy retries; the page's writes are
		// small and already debounced.
		db.SetMaxOpenConns(1)
		for _, pragma := range []string{
			`PRAGMA journal_mode = WAL`,
			`PRAGMA busy_timeout = 5000`,
			`PRAGMA foreign_keys = ON`,
		} {
			if _, err := db.Exec(pragma); err != nil {
				db.Close()
				s.err = err
				return
			}
		}
		if err := createSchema(db); err != nil {
			db.Close()
			s.err = err
			return
		}
		s.db = db
		s.migrateLegacy()
	})
	return s.err
}

func createSchema(db *sql.DB) error {
	_, err := db.Exec(`
CREATE TABLE IF NOT EXISTS docs (
	id            INTEGER PRIMARY KEY,
	kind          TEXT NOT NULL,
	url           TEXT NOT NULL,
	format        TEXT NOT NULL DEFAULT '',
	title         TEXT NOT NULL DEFAULT '',
	title_locked  INTEGER NOT NULL DEFAULT 0,
	source        TEXT NOT NULL DEFAULT 'web',
	split         INTEGER NOT NULL DEFAULT 1,
	split_width   REAL NOT NULL DEFAULT 440,
	zoom          REAL NOT NULL DEFAULT 1,
	results       TEXT NOT NULL DEFAULT '[]',
	result_count  INTEGER NOT NULL DEFAULT 0,
	in_history    INTEGER NOT NULL DEFAULT 1,
	created_at    INTEGER NOT NULL,
	updated_at    INTEGER NOT NULL,
	UNIQUE(kind, url)
);
CREATE TABLE IF NOT EXISTS favorites (
	doc_id       INTEGER PRIMARY KEY REFERENCES docs(id) ON DELETE CASCADE,
	favorited_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS favorite_tags (
	doc_id INTEGER NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
	label  TEXT NOT NULL,
	PRIMARY KEY (doc_id, label)
);
CREATE TABLE IF NOT EXISTS open_tabs (
	ord    INTEGER PRIMARY KEY,
	doc_id INTEGER NOT NULL REFERENCES docs(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS app_state (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS docs_history ON docs(in_history, updated_at DESC);
`)
	return err
}

// migrateLegacy imports a session.json written by an older build, once. The
// old file is kept beside the database with a .migrated suffix.
func (s *Session) migrateLegacy() {
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM docs`).Scan(&n); err != nil || n > 0 {
		return
	}
	data, err := os.ReadFile(filepath.Join(s.dir, "session.json"))
	if err != nil || len(data) == 0 {
		return
	}
	if err := s.importLocked(string(data)); err != nil {
		return
	}
	s.markLegacyMigrated()
}

func (s *Session) markLegacyMigrated() {
	old := filepath.Join(s.dir, "session.json")
	if _, err := os.Stat(old); err != nil {
		return
	}
	_ = os.Rename(old, old+".migrated")
}

func (s *Session) loadLocked() (startupState, error) {
	state := startupState{
		Tabs:      []storedTab{},
		Recent:    []docSummary{},
		Favorites: []docSummary{},
	}
	rows, err := s.db.Query(`SELECT doc_id FROM open_tabs ORDER BY ord`)
	if err != nil {
		return state, err
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return state, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	for _, id := range ids {
		tab, err := s.loadTab(id)
		if err != nil {
			return state, err
		}
		state.Tabs = append(state.Tabs, tab)
	}
	if v, err := s.stateValue("active"); err == nil {
		fmt.Sscanf(v, "%d", &state.Active)
	}
	if state.Active < 0 || state.Active >= len(state.Tabs) {
		state.Active = 0
	}
	state.Recent, err = s.summariesLocked(false)
	if err != nil {
		return state, err
	}
	state.Favorites, err = s.summariesLocked(true)
	if err != nil {
		return state, err
	}
	state.NextResultID, err = s.nextResultID()
	return state, err
}

func (s *Session) summariesLocked(favorites bool) ([]docSummary, error) {
	var query string
	if favorites {
		query = `SELECT d.kind, d.format, d.title, d.url, d.source, d.result_count, f.favorited_at, d.id
			FROM favorites f JOIN docs d ON d.id = f.doc_id
			ORDER BY f.favorited_at DESC, d.id DESC`
	} else {
		query = `SELECT kind, format, title, url, source, result_count, updated_at, id
			FROM docs WHERE in_history = 1 AND url <> ?
			ORDER BY updated_at DESC, id DESC LIMIT ?`
	}
	var rows *sql.Rows
	var err error
	if favorites {
		rows, err = s.db.Query(query)
	} else {
		rows, err = s.db.Query(query, guideURL, historyRecentLimit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []docSummary{}
	var favoriteIDs []int64
	for rows.Next() {
		var d docSummary
		var when int64
		var id int64
		if err := rows.Scan(&d.Kind, &d.Format, &d.Title, &d.URL, &d.Source, &d.ResultCount, &when, &id); err != nil {
			return nil, err
		}
		if favorites {
			d.FavoritedAt = when
			favoriteIDs = append(favoriteIDs, id)
		} else {
			d.UpdatedAt = when
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	// The single connection is free again; labels are read after the rows
	// above are closed rather than nested inside the open cursor.
	if favorites {
		for i, id := range favoriteIDs {
			tags, err := s.tagsLocked(id)
			if err != nil {
				return nil, err
			}
			out[i].Tags = tags
		}
	}
	return out, nil
}

func (s *Session) loadTab(id int64) (storedTab, error) {
	var tab storedTab
	var results string
	var titleLocked, split int
	err := s.db.QueryRow(`SELECT kind, format, title_locked, title, url, source, split,
		split_width, zoom, results FROM docs WHERE id = ?`, id).Scan(
		&tab.Kind, &tab.Format, &titleLocked, &tab.Title, &tab.URL, &tab.Source,
		&split, &tab.SplitWidth, &tab.Zoom, &results)
	if err != nil {
		return tab, err
	}
	tab.TitleLocked = titleLocked != 0
	tab.Split = split != 0
	if err := json.Unmarshal([]byte(results), &tab.Results); err != nil {
		tab.Results = []storedResult{}
	}
	if tab.Results == nil {
		tab.Results = []storedResult{}
	}
	// A write can be interrupted mid-stream; a stored "streaming" would spin
	// forever in the page, so it is settled to "done" with what it has.
	for i := range tab.Results {
		if tab.Results[i].Status == "streaming" {
			tab.Results[i].Status = "done"
		}
		for j := range tab.Results[i].Turns {
			if tab.Results[i].Turns[j].Status == "streaming" {
				tab.Results[i].Turns[j].Status = "done"
			}
		}
	}
	return tab, nil
}

func (s *Session) saveDocumentLocked(tab storedTab, touch bool) error {
	tab.Kind = kindOf(tab.Kind)
	if tab.Source == "" {
		tab.Source = "web"
	}
	if tab.SplitWidth <= 0 {
		tab.SplitWidth = 440
	}
	if tab.Zoom <= 0 {
		tab.Zoom = 1
	}
	if tab.Results == nil {
		tab.Results = []storedResult{}
	}
	results, err := json.Marshal(tab.Results)
	if err != nil {
		return err
	}
	now := time.Now().UnixMilli()
	if touch {
		// Two reads can land in the same millisecond; keeping the stamp
		// strictly increasing makes "most recent" unambiguous.
		var latest int64
		if err := s.db.QueryRow(`SELECT COALESCE(MAX(updated_at), 0) FROM docs`).Scan(&latest); err != nil {
			return err
		}
		if now <= latest {
			now = latest + 1
		}
	}
	id, ok, err := s.docID(tab.Kind, tab.URL)
	if err != nil {
		return err
	}
	if ok {
		if touch {
			_, err = s.db.Exec(`UPDATE docs SET format = ?, title = ?, title_locked = ?,
				source = ?, split = ?, split_width = ?, zoom = ?, results = ?, result_count = ?,
				in_history = 1, updated_at = ? WHERE id = ?`,
				tab.Format, tab.Title, boolInt(tab.TitleLocked), tab.Source, boolInt(tab.Split),
				tab.SplitWidth, tab.Zoom, string(results), len(tab.Results), now, id)
		} else {
			_, err = s.db.Exec(`UPDATE docs SET format = ?, title = ?, title_locked = ?,
				source = ?, split = ?, split_width = ?, zoom = ?, results = ?, result_count = ?,
				in_history = 1 WHERE id = ?`,
				tab.Format, tab.Title, boolInt(tab.TitleLocked), tab.Source, boolInt(tab.Split),
				tab.SplitWidth, tab.Zoom, string(results), len(tab.Results), id)
		}
	} else {
		_, err = s.db.Exec(`INSERT INTO docs(kind, url, format, title, title_locked, source,
			split, split_width, zoom, results, result_count, in_history, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
			tab.Kind, tab.URL, tab.Format, tab.Title, boolInt(tab.TitleLocked), tab.Source,
			boolInt(tab.Split), tab.SplitWidth, tab.Zoom, string(results), len(tab.Results), now, now)
	}
	if err != nil {
		return err
	}
	return s.bumpNextResultID(tab.Results)
}

func (s *Session) setTagsLocked(id int64, tagsJSON string) error {
	var labels []string
	if tagsJSON != "" {
		if err := json.Unmarshal([]byte(tagsJSON), &labels); err != nil {
			return fmt.Errorf("标签不是合法 JSON: %w", err)
		}
	}
	labels = normalizeTags(labels)
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM favorite_tags WHERE doc_id = ?`, id); err != nil {
		return err
	}
	for _, label := range labels {
		if _, err := tx.Exec(`INSERT INTO favorite_tags(doc_id, label) VALUES (?, ?)`, id, label); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Session) tagsLocked(id int64) ([]string, error) {
	rows, err := s.db.Query(`SELECT label FROM favorite_tags WHERE doc_id = ? ORDER BY rowid`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var tags []string
	for rows.Next() {
		var label string
		if err := rows.Scan(&label); err != nil {
			return nil, err
		}
		tags = append(tags, label)
	}
	return tags, rows.Err()
}

func (s *Session) docID(kind, url string) (int64, bool, error) {
	return docIDWith(s.db, kind, url)
}

// queryRower is a *sql.DB or a *sql.Tx: reading an id inside a transaction
// must use the transaction, or it would wait for the connection the
// transaction already holds.
type queryRower interface {
	QueryRow(query string, args ...any) *sql.Row
}

func docIDWith(q queryRower, kind, url string) (int64, bool, error) {
	kind = kindOf(kind)
	var id int64
	err := q.QueryRow(`SELECT id FROM docs WHERE kind = ? AND url = ?`, kind, url).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return id, true, nil
}

func (s *Session) stateValue(key string) (string, error) {
	var value string
	err := s.db.QueryRow(`SELECT value FROM app_state WHERE key = ?`, key).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return value, err
}

func (s *Session) nextResultID() (int, error) {
	if v, err := s.stateValue("next_result_id"); err == nil && v != "" {
		var n int
		if _, err := fmt.Sscanf(v, "%d", &n); err == nil && n > 0 {
			return n, nil
		}
	}
	// No counter yet (a database migrated from before the counter existed):
	// find the largest id any stored document carries.
	rows, err := s.db.Query(`SELECT results FROM docs WHERE result_count > 0`)
	if err != nil {
		return 1, err
	}
	defer rows.Close()
	max := 0
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return 1, err
		}
		var results []storedResult
		if err := json.Unmarshal([]byte(raw), &results); err != nil {
			continue
		}
		for _, r := range results {
			if r.ID > max {
				max = r.ID
			}
		}
	}
	return max + 1, rows.Err()
}

func (s *Session) bumpNextResultID(results []storedResult) error {
	next, err := s.nextResultID()
	if err != nil {
		return err
	}
	for _, r := range results {
		if r.ID >= next {
			next = r.ID + 1
		}
	}
	_, err = s.db.Exec(`INSERT INTO app_state(key, value) VALUES ('next_result_id', ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`, fmt.Sprintf("%d", next))
	return err
}

// ---- legacy import ----

type legacyDoc struct {
	Kind        string         `json:"kind"`
	Format      string         `json:"format"`
	TitleLocked bool           `json:"titleLocked"`
	Title       string         `json:"title"`
	URL         string         `json:"url"`
	Source      string         `json:"source"`
	Results     []storedResult `json:"results"`
	Split       *bool          `json:"split"`
	SplitWidth  *float64       `json:"splitWidth"`
	Zoom        *float64       `json:"zoom"`
	UpdatedAt   int64          `json:"updatedAt"`
	FavoritedAt int64          `json:"favoritedAt"`
	Tags        []string       `json:"tags"`
}

type legacySession struct {
	Version   int         `json:"version"`
	Tabs      []legacyDoc `json:"tabs"`
	Active    int         `json:"active"`
	Recent    []legacyDoc `json:"recent"`
	Favorites []legacyDoc `json:"favorites"`
}

func (s *Session) importLocked(data string) error {
	var session legacySession
	if err := json.Unmarshal([]byte(data), &session); err != nil {
		return errors.New("会话数据不是合法 JSON")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, table := range []string{"open_tabs", "favorite_tags", "favorites", "docs", "app_state"} {
		if _, err := tx.Exec(`DELETE FROM ` + table); err != nil {
			return err
		}
	}
	nextID := 1
	type pending struct {
		doc       legacyDoc
		updatedAt int64
		inHistory bool
		favorite  bool
	}
	byKey := map[string]*pending{}
	order := []string{}
	add := func(doc legacyDoc, updatedAt int64, inHistory, favorite bool) {
		doc.Kind = kindOf(doc.Kind)
		if doc.URL == "" || doc.URL == guideURL {
			return
		}
		key := doc.Kind + "|" + doc.URL
		if existing, ok := byKey[key]; ok {
			// A tab's live results win over an older snapshot; a favorite
			// keeps its labels either way.
			if len(existing.doc.Results) == 0 && len(doc.Results) > 0 {
				existing.doc = doc
			}
			existing.inHistory = existing.inHistory || inHistory
			existing.favorite = existing.favorite || favorite
			if favorite && len(doc.Tags) > 0 {
				existing.doc.Tags = doc.Tags
			}
			if updatedAt > existing.updatedAt {
				existing.updatedAt = updatedAt
			}
			return
		}
		byKey[key] = &pending{doc: doc, updatedAt: updatedAt, inHistory: inHistory, favorite: favorite}
		order = append(order, key)
	}
	now := time.Now().UnixMilli()
	for _, tab := range session.Tabs {
		add(tab, now, true, false)
	}
	for _, doc := range session.Recent {
		updated := doc.UpdatedAt
		if updated == 0 {
			updated = now
		}
		add(doc, updated, true, false)
	}
	for _, doc := range session.Favorites {
		favorited := doc.FavoritedAt
		if favorited == 0 {
			favorited = now
		}
		add(doc, favorited, false, true)
	}
	ids := map[string]int64{}
	for _, key := range order {
		item := byKey[key]
		doc := item.doc
		split := doc.Split == nil || *doc.Split
		width := 440.0
		if doc.SplitWidth != nil && *doc.SplitWidth > 0 {
			width = *doc.SplitWidth
		}
		zoom := 1.0
		if doc.Zoom != nil && *doc.Zoom > 0 {
			zoom = *doc.Zoom
		}
		results := foldLegacyResults(doc.Results)
		for i := range results {
			results[i].ID = nextID
			nextID++
		}
		raw, err := json.Marshal(results)
		if err != nil {
			return err
		}
		res, err := tx.Exec(`INSERT INTO docs(kind, url, format, title, title_locked, source,
			split, split_width, zoom, results, result_count, in_history, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			kindOf(doc.Kind), doc.URL, doc.Format, doc.Title, boolInt(doc.TitleLocked),
			defaultSource(doc), boolInt(split), width, zoom, string(raw), len(results),
			boolInt(item.inHistory), now, item.updatedAt)
		if err != nil {
			return err
		}
		id, err := res.LastInsertId()
		if err != nil {
			return err
		}
		ids[key] = id
		if item.favorite {
			favorited := doc.FavoritedAt
			if favorited == 0 {
				favorited = now
			}
			if _, err := tx.Exec(`INSERT INTO favorites(doc_id, favorited_at) VALUES (?, ?)`, id, favorited); err != nil {
				return err
			}
			for _, label := range normalizeTags(doc.Tags) {
				if _, err := tx.Exec(`INSERT INTO favorite_tags(doc_id, label) VALUES (?, ?)`, id, label); err != nil {
					return err
				}
			}
		}
	}
	for i, tab := range session.Tabs {
		if tab.URL == "" || tab.URL == guideURL {
			continue
		}
		id, ok := ids[tab.Kind+"|"+tab.URL]
		if !ok {
			continue
		}
		if _, err := tx.Exec(`INSERT INTO open_tabs(ord, doc_id) VALUES (?, ?)`, i, id); err != nil {
			return err
		}
	}
	active := session.Active
	if active < 0 || active >= len(session.Tabs) {
		active = 0
	}
	for key, value := range map[string]string{
		"active":         fmt.Sprintf("%d", active),
		"next_result_id": fmt.Sprintf("%d", nextID),
	} {
		if _, err := tx.Exec(`INSERT INTO app_state(key, value) VALUES (?, ?)`, key, value); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// foldLegacyResults folds the extra cards of an old multi-card conversation
// into turns of its first card.
func foldLegacyResults(results []storedResult) []storedResult {
	roots := map[int]int{}
	out := []storedResult{}
	for _, r := range results {
		if r.SessionID == nil {
			out = append(out, r)
			continue
		}
		if idx, ok := roots[*r.SessionID]; ok {
			out[idx].Turns = append(out[idx].Turns, storedTurn{
				Prompt: r.Prompt, Content: r.Content, Status: r.Status, Error: r.Error,
			})
			continue
		}
		roots[*r.SessionID] = len(out)
		out = append(out, r)
	}
	return out
}

func normalizeTags(labels []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, label := range labels {
		label = strings.TrimSpace(label)
		if label == "" {
			continue
		}
		key := strings.ToLower(label)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, label)
		if len(out) == maxFavoriteTags {
			break
		}
	}
	return out
}

func kindOf(kind string) string {
	if kind == "pdf" {
		return "pdf"
	}
	return "html"
}

func defaultSource(doc legacyDoc) string {
	if doc.Source == "file" || doc.Kind == "pdf" || strings.HasPrefix(doc.URL, "/") {
		return "file"
	}
	return "web"
}

func boolInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

// ---- JSON shapes shared with the page ----

type storedTurn struct {
	Prompt  string `json:"prompt"`
	Content string `json:"content"`
	Status  string `json:"status"`
	Error   string `json:"error,omitempty"`
}

// docImage is one picture the body showed at a marker's place in a
// whole-body translation, kept so the result can draw it there again.
type docImage struct {
	Kind string `json:"kind"`
	Src  string `json:"src"`
	Base string `json:"base,omitempty"`
	Alt  string `json:"alt,omitempty"`
}

type storedResult struct {
	ID           int          `json:"id"`
	Kind         string       `json:"kind"`
	SessionID    *int         `json:"sessionId,omitempty"`
	SourceText   string       `json:"sourceText"`
	SourceMarkup string       `json:"sourceMarkup,omitempty"`
	ContextText  string       `json:"contextText,omitempty"`
	Images       []docImage   `json:"images,omitempty"`
	Prompt       string       `json:"prompt,omitempty"`
	Content      string       `json:"content"`
	Status       string       `json:"status"`
	Error        string       `json:"error,omitempty"`
	Turns        []storedTurn `json:"turns,omitempty"`
	Scope        string       `json:"scope,omitempty"`
}

type storedTab struct {
	Kind        string         `json:"kind"`
	Format      string         `json:"format,omitempty"`
	TitleLocked bool           `json:"titleLocked,omitempty"`
	Title       string         `json:"title"`
	URL         string         `json:"url"`
	Source      string         `json:"source"`
	Results     []storedResult `json:"results"`
	Split       bool           `json:"split"`
	SplitWidth  float64        `json:"splitWidth"`
	Zoom        float64        `json:"zoom"`
}

type docSummary struct {
	Kind        string   `json:"kind"`
	Format      string   `json:"format,omitempty"`
	Title       string   `json:"title"`
	URL         string   `json:"url"`
	Source      string   `json:"source"`
	UpdatedAt   int64    `json:"updatedAt,omitempty"`
	FavoritedAt int64    `json:"favoritedAt,omitempty"`
	Tags        []string `json:"tags,omitempty"`
	ResultCount int      `json:"resultCount"`
}

type startupState struct {
	Tabs         []storedTab  `json:"tabs"`
	Active       int          `json:"active"`
	Recent       []docSummary `json:"recent"`
	Favorites    []docSummary `json:"favorites"`
	NextResultID int          `json:"nextResultId"`
}
