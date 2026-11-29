package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

// newTestSettings returns settings that skip the on-disk load and use cfg.
func newTestSettings(cfg Config) *Settings {
	s := newSettings()
	s.once.Do(func() {}) // consume the lazy load; tests never touch App paths
	s.cfg = cfg
	return s
}

const sseBody = `event: message_start
data: {"type":"message_start"}

event: content_block_start
data: {"type":"content_block_start"}

event: content_block_delta
data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}

event: content_block_delta
data: {"type":"content_block_delta","delta":{"type":"text_delta","text":", "}}

event: content_block_delta
data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"world!"}}

event: content_block_stop
data: {"type":"content_block_stop"}

event: message_stop
data: {"type":"message_stop"}
`

func TestAnthropicCompleteStreams(t *testing.T) {
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		if r.Header.Get("x-api-key") != "tok" {
			t.Errorf("missing x-api-key header")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, sseBody)
	}))
	defer srv.Close()

	var deltas []string
	err := anthropicComplete(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", "user", func(s string) error {
		deltas = append(deltas, s)
		return nil
	})
	if err != nil {
		t.Fatalf("anthropicComplete: %v", err)
	}
	if got := strings.Join(deltas, ""); got != "Hello, world!" {
		t.Fatalf("deltas = %q, want %q", got, "Hello, world!")
	}
	if gotPath != "/v1/messages" {
		t.Fatalf("path = %q, want /v1/messages", gotPath)
	}
}

func TestMessagesURL(t *testing.T) {
	cases := map[string]string{
		"https://api.anthropic.com":             "https://api.anthropic.com/v1/messages",
		"https://api.anthropic.com/":            "https://api.anthropic.com/v1/messages",
		"https://proxy.example.com/v1":          "https://proxy.example.com/v1/messages",
		"https://proxy.example.com/v1/":         "https://proxy.example.com/v1/messages",
		"https://proxy.example.com/v1/messages": "https://proxy.example.com/v1/messages",
	}
	for base, want := range cases {
		if got := messagesURL(base); got != want {
			t.Errorf("messagesURL(%q) = %q, want %q", base, got, want)
		}
	}
}

func TestAnthropicCompleteV1Base(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" {
			t.Errorf("path = %q, want /v1/messages", r.URL.Path)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, sseBody)
	}))
	defer srv.Close()

	var sb strings.Builder
	err := anthropicComplete(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL + "/v1", Token: "tok", Model: "m",
	}, "sys", "user", func(s string) error {
		sb.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("anthropicComplete: %v", err)
	}
	if sb.String() != "Hello, world!" {
		t.Fatalf("got %q", sb.String())
	}
}

func TestAnthropicCompleteAPIError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprint(w, `{"error":{"message":"max_tokens is required"}}`)
	}))
	defer srv.Close()

	err := anthropicComplete(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", "user", func(string) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "max_tokens is required") {
		t.Fatalf("err = %v, want API error with message", err)
	}
}

func TestAnthropicCompleteStreamError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Hi\"}}\n\n"+
			"data: {\"type\":\"error\",\"error\":{\"message\":\"overloaded\"}}\n\n")
	}))
	defer srv.Close()

	var got []string
	err := anthropicComplete(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", "user", func(s string) error {
		got = append(got, s)
		return nil
	})
	if err == nil || !strings.Contains(err.Error(), "overloaded") {
		t.Fatalf("err = %v, want overloaded error", err)
	}
	if len(got) != 1 || got[0] != "Hi" {
		t.Fatalf("deltas = %v", got)
	}
}

func TestCompleteEndToEnd(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, sseBody)
	}))
	defer srv.Close()

	s := newTestSettings(Config{Providers: []Provider{{
		Name: "test", BaseURL: srv.URL, Token: "tok", Model: "m",
	}}, ActiveIndex: 0})
	llm := &LLM{settings: s, client: srv.Client()}

	var got []string
	if err := llm.complete(context.Background(), "sys", "user", func(s string) error {
		got = append(got, s)
		return nil
	}); err != nil {
		t.Fatalf("complete: %v", err)
	}
	if strings.Join(got, "") != "Hello, world!" {
		t.Fatalf("got %v", got)
	}
}

func TestCompleteNoProvider(t *testing.T) {
	s := newTestSettings(Config{Providers: []Provider{{Name: "x", BaseURL: "", Token: "", Model: ""}}})
	llm := &LLM{settings: s, client: http.DefaultClient}
	err := llm.complete(context.Background(), "sys", "user", func(string) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "配置不完整") {
		t.Fatalf("err = %v, want incomplete-provider error", err)
	}
}

func TestAnthropicCompleteCancel(t *testing.T) {
	block := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-block
	}))
	defer func() { close(block); srv.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	err := anthropicComplete(ctx, srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", "user", func(string) error { return nil })
	if err == nil {
		t.Fatal("want context error")
	}
}

func TestAnthropicCompleteMessagesSendsHistory(t *testing.T) {
	var got []map[string]string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []map[string]string `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode body: %v", err)
		}
		got = req.Messages
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, sseBody)
	}))
	defer srv.Close()

	err := anthropicCompleteMessages(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", []Message{
		{Role: "user", Content: "Selected text:\n\nx\n\nQuestion or instruction:\n\nwhy?"},
		{Role: "assistant", Content: "because"},
		{Role: "user", Content: "and?"},
	}, func(string) error { return nil })
	if err != nil {
		t.Fatalf("anthropicCompleteMessages: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("messages = %v, want 3 turns", got)
	}
	for i, role := range []string{"user", "assistant", "user"} {
		if got[i]["role"] != role {
			t.Errorf("messages[%d].role = %q, want %q", i, got[i]["role"], role)
		}
	}
	if got[0]["content"] != "Selected text:\n\nx\n\nQuestion or instruction:\n\nwhy?" {
		t.Errorf("messages[0].content = %q", got[0]["content"])
	}
}

func TestAskPromptsGuideDiagrams(t *testing.T) {
	var systems []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			System string `json:"system"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode body: %v", err)
		}
		systems = append(systems, req.System)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"type\":\"message_stop\"}\n\n")
	}))
	defer srv.Close()

	l := newLLM(newTestSettings(Config{
		Engine:    EngineProvider,
		Providers: []Provider{{Name: "test", BaseURL: srv.URL, Token: "tok", Model: "m"}},
	}))
	out := &mygo.Channel[string]{}
	if err := l.Ask(context.Background(), []Message{{Role: "user", Content: "why?"}}, out); err != nil {
		t.Fatalf("Ask: %v", err)
	}
	if err := l.AskDocument(context.Background(), "why?", "text", out); err != nil {
		t.Fatalf("AskDocument: %v", err)
	}
	if len(systems) != 2 {
		t.Fatalf("requests = %d, want 2", len(systems))
	}
	for _, system := range systems {
		for _, want := range []string{"ASCII art", "```mermaid", "```svg", "LaTeX", "$$"} {
			if !strings.Contains(system, want) {
				t.Errorf("system prompt lacks %q: %s", want, system)
			}
		}
	}
}

func TestTranslatePromptsPreserveMarkup(t *testing.T) {
	var systems []string
	var users []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			System   string `json:"system"`
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode body: %v", err)
		}
		systems = append(systems, req.System)
		if len(req.Messages) > 0 {
			users = append(users, req.Messages[0].Content)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"type\":\"message_stop\"}\n\n")
	}))
	defer srv.Close()

	l := newLLM(newTestSettings(Config{
		Engine:    EngineProvider,
		Providers: []Provider{{Name: "test", BaseURL: srv.URL, Token: "tok", Model: "m"}},
	}))
	out := &mygo.Channel[string]{}
	selection := "## Title\n\n**bold** and *italic* with `code`."
	document := "## Title\n\n- first\n- second"
	if err := l.Translate(context.Background(), selection, "context", out); err != nil {
		t.Fatalf("Translate: %v", err)
	}
	if err := l.TranslateDocument(context.Background(), document, out); err != nil {
		t.Fatalf("TranslateDocument: %v", err)
	}
	if len(systems) != 2 {
		t.Fatalf("requests = %d, want 2", len(systems))
	}
	for _, system := range systems {
		for _, want := range []string{"Markdown", "heading levels", "exact original level", "fenced code", "list type and nesting", "reasoning or thinking process"} {
			if !strings.Contains(system, want) {
				t.Errorf("system prompt lacks %q: %s", want, system)
			}
		}
	}
	// The e2e mock recognizes whole-document translations by this phrase.
	if !strings.Contains(systems[1], "main article body") {
		t.Errorf("document prompt lacks %q: %s", "main article body", systems[1])
	}
	if len(users) != 2 {
		t.Fatalf("user turns = %d, want 2", len(users))
	}
	if !strings.Contains(users[0], selection) {
		t.Errorf("selection markup not sent verbatim: %q", users[0])
	}
	if !strings.Contains(users[1], document) {
		t.Errorf("document markup not sent verbatim: %q", users[1])
	}
}

func TestNormalizeHistory(t *testing.T) {
	// Empty turns drop; same-role neighbors merge; a broken role fails;
	// an empty conversation fails; an assistant tail fails.
	msgs, err := normalizeHistory([]Message{
		{Role: "user", Content: "one"},
		{Role: "user", Content: ""}, // dropped
		{Role: "assistant", Content: "two"},
		{Role: "assistant", Content: "two-and-a-half"}, // merged
		{Role: "user", Content: "three"},
	})
	if err != nil {
		t.Fatalf("normalizeHistory: %v", err)
	}
	want := []Message{
		{Role: "user", Content: "one"},
		{Role: "assistant", Content: "two\n\ntwo-and-a-half"},
		{Role: "user", Content: "three"},
	}
	if len(msgs) != len(want) {
		t.Fatalf("msgs = %v, want %v", msgs, want)
	}
	for i := range want {
		if msgs[i] != want[i] {
			t.Errorf("msgs[%d] = %+v, want %+v", i, msgs[i], want[i])
		}
	}

	if _, err := normalizeHistory(nil); err == nil {
		t.Error("empty history: want error")
	}
	if _, err := normalizeHistory([]Message{{Role: "user", Content: "q"}, {Role: "assistant", Content: "a"}}); err == nil {
		t.Error("assistant tail: want error")
	}
	if _, err := normalizeHistory([]Message{{Role: "system", Content: "x"}}); err == nil {
		t.Error("broken role: want error")
	}
}

// fakeLogoscode writes an executable stand-in for the CLI that prints the
// given JSONL lines.
func fakeLogoscode(t *testing.T, lines string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake CLI is a shell script")
	}
	path := filepath.Join(t.TempDir(), "logoscode")
	script := "#!/bin/sh\n" + lines
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatalf("writing the fake CLI: %v", err)
	}
	return path
}

func TestLogoscodeStreamsDeltas(t *testing.T) {
	bin := fakeLogoscode(t, `echo '{"type":"text","part":{"text":"prompt echo"}}'
echo '{"type":"text_delta","delta":"你好"}'
echo '{"type":"text_delta","delta":"，世界。"}'
echo '{"type":"text","part":{"text":"你好，世界。"}}'
echo '{"type":"step_finish","part":{"reason":"stop"}}'
`)
	l := newLLM(newTestSettings(Config{Engine: EngineLogoscode, Logoscode: LogoscodeConfig{Command: bin}}))
	var got strings.Builder
	err := l.logoscode(context.Background(), LogoscodeConfig{Command: bin}, "hi", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("logoscode: %v", err)
	}
	// Only deltas count: the whole "text" events would duplicate the answer
	// (and the first one echoes the user's prompt).
	if got.String() != "你好，世界。" {
		t.Fatalf("deltas = %q", got.String())
	}
}

func TestSplitArgs(t *testing.T) {
	cases := []struct {
		in   string
		want []string
	}{
		{"", nil},
		{"--attach http://localhost:4096", []string{"--attach", "http://localhost:4096"}},
		{`--label "two words" --path 'a b'`, []string{"--label", "two words", "--path", "a b"}},
		{`--path a\ b`, []string{"--path", "a b"}},
		{`--empty ""  --flag`, []string{"--empty", "", "--flag"}},
	}
	for _, c := range cases {
		if got := splitArgs(c.in); !slices.Equal(got, c.want) {
			t.Errorf("splitArgs(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestLogoscodePassesExtraArgs(t *testing.T) {
	bin := fakeLogoscode(t, `printf '{"type":"text_delta","delta":"%s"}\n' "$*"
`)
	l := newLLM(newTestSettings(Config{Engine: EngineLogoscode, Logoscode: LogoscodeConfig{Command: bin}}))
	var got strings.Builder
	cfg := LogoscodeConfig{Command: bin, ExtraArgs: "--attach http://localhost:4096"}
	err := l.logoscode(context.Background(), cfg, "hi", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("logoscode: %v", err)
	}
	want := "run --format json --attach http://localhost:4096 hi"
	if got.String() != want {
		t.Fatalf("args = %q, want %q", got.String(), want)
	}
}

func TestLogoscodeDropsControlCharacters(t *testing.T) {
	// A PDF text layer can carry U+0000 for a glyph without a Unicode
	// mapping, and a NUL byte in argv makes exec fail with EINVAL.
	bin := fakeLogoscode(t, `echo '{"type":"text_delta","delta":"ok"}'
`)
	l := newLLM(newTestSettings(Config{Engine: EngineLogoscode, Logoscode: LogoscodeConfig{Command: bin}}))
	var got strings.Builder
	err := l.logoscode(context.Background(), LogoscodeConfig{Command: bin}, "E\x00Q = \u0000α\nnext\tline", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("logoscode: %v", err)
	}
	if got.String() != "ok" {
		t.Fatalf("deltas = %q", got.String())
	}
}

func TestStripControlArgs(t *testing.T) {
	got := stripControlArgs([]string{"run", "E\x00Q = \u0000α\nnext\tline\r\x1b"})
	want := []string{"run", "EQ = α\nnext\tline"}
	if !slices.Equal(got, want) {
		t.Fatalf("stripControlArgs = %q, want %q", got, want)
	}
}

func TestLogoscodeErrorEvent(t *testing.T) {
	bin := fakeLogoscode(t, `echo '{"type":"error","error":{"name":"UnknownError","data":{"message":"Model not found: no-such/model."}}}'
`)
	l := newLLM(newTestSettings(Config{Engine: EngineLogoscode, Logoscode: LogoscodeConfig{Command: bin}}))
	err := l.logoscode(context.Background(), LogoscodeConfig{Command: bin}, "hi", func(string) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "Model not found") {
		t.Fatalf("err = %v, want the CLI's message", err)
	}
}

func TestConversationPromptCarriesHistory(t *testing.T) {
	got := conversationPrompt("SYS", []Message{
		{Role: "user", Content: "Selected text: X"},
		{Role: "assistant", Content: "Earlier answer"},
		{Role: "user", Content: "Follow-up"},
	})
	for _, want := range []string{"SYS", "Selected text: X", "Assistant:", "Earlier answer", "User:", "Follow-up"} {
		if !strings.Contains(got, want) {
			t.Errorf("prompt misses %q: %s", want, got)
		}
	}
}

func TestLogoscodeUsesItsOwnNodeRuntime(t *testing.T) {
	// A desktop launcher may export NODE. The CLI must not inherit it, or it
	// rejects the foreign runtime instead of using its embedded Node.
	t.Setenv("NODE", "/opt/homebrew/bin/node")
	t.Setenv("NODE_OPTIONS", "--require=/tmp/incompatible.js")
	bin := fakeLogoscode(t, `if [ -n "$NODE" ]; then
  echo '{"type":"text_delta","delta":"node-env-present"}'
else
  echo '{"type":"text_delta","delta":"node-env-clear"}'
fi
`)
	l := newLLM(newTestSettings(Config{Engine: EngineLogoscode, Logoscode: LogoscodeConfig{Command: bin}}))
	var got strings.Builder
	err := l.logoscode(context.Background(), LogoscodeConfig{Command: bin}, "hi", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("logoscode: %v", err)
	}
	if got.String() != "node-env-clear" {
		t.Fatalf("child env = %q, want NODE unset", got.String())
	}
}
