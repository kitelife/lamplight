package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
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
	err := anthropicCompleteMessages(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", []Message{{Role: "user", Content: "user"}}, func(s string) error {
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
	err := anthropicCompleteMessages(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL + "/v1", Token: "tok", Model: "m",
	}, "sys", []Message{{Role: "user", Content: "user"}}, func(s string) error {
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

	err := anthropicCompleteMessages(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", []Message{{Role: "user", Content: "user"}}, func(string) error { return nil })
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
	err := anthropicCompleteMessages(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", []Message{{Role: "user", Content: "user"}}, func(s string) error {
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
	err := anthropicCompleteMessages(ctx, srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", []Message{{Role: "user", Content: "user"}}, func(string) error { return nil })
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
	// A continued whole-body translation brings its image markers, so the
	// follow-up conversation keeps them too.
	if !strings.Contains(systems[0], "%%LP-IMG-") {
		t.Errorf("Ask prompt lacks image marker rules: %s", systems[0])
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
	document := "## Title\n\n%%LP-IMG-1%%\n\n- first\n- second"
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
	// A whole-body translation keeps the pictures' markers at their places.
	if !strings.Contains(systems[1], "%%LP-IMG-") {
		t.Errorf("document prompt lacks image marker rules: %s", systems[1])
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

// fakeCLI writes an executable stand-in for an agent CLI that runs the given
// shell body.
func fakeCLI(t *testing.T, name, body string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake CLI is a shell script")
	}
	path := filepath.Join(t.TempDir(), name)
	script := "#!/bin/sh\n" + body
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatalf("writing the fake CLI: %v", err)
	}
	return path
}

func TestAgentCLIStreamsDeltas(t *testing.T) {
	bin := fakeCLI(t, "agentcli", `echo '{"type":"text","part":{"text":"prompt echo"}}'
echo '{"type":"text_delta","delta":"你好"}'
echo '{"type":"text_delta","delta":"，世界。"}'
echo '{"type":"text","part":{"text":"你好，世界。"}}'
echo '{"type":"step_finish","part":{"reason":"stop"}}'
`)
	l := newLLM(newTestSettings(Config{Engine: EngineAgentCLI, AgentCLI: AgentCLIConfig{Command: bin}}))
	var got strings.Builder
	err := l.agentCLI(context.Background(), AgentCLIConfig{Command: bin}, "hi", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("agent CLI: %v", err)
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

func TestAgentCLIExpandsPlaceholders(t *testing.T) {
	bin := fakeCLI(t, "agentcli", `printf '{"type":"text_delta","delta":"%s"}\n' "$*"
`)
	l := newLLM(newTestSettings(Config{Engine: EngineAgentCLI, AgentCLI: AgentCLIConfig{Command: bin}}))
	var got strings.Builder
	cfg := AgentCLIConfig{Command: bin, Model: "gpt-5", ExtraArgs: "--model {model} -p {prompt}"}
	err := l.agentCLI(context.Background(), cfg, "hi", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("agent CLI: %v", err)
	}
	want := "--model gpt-5 -p hi"
	if got.String() != want {
		t.Fatalf("args = %q, want %q", got.String(), want)
	}
}

func TestAgentCLIAppendsModelFlagWithoutPlaceholder(t *testing.T) {
	bin := fakeCLI(t, "agentcli", `printf '{"type":"text_delta","delta":"%s"}\n' "$*"
`)
	l := newLLM(newTestSettings(Config{Engine: EngineAgentCLI, AgentCLI: AgentCLIConfig{Command: bin}}))
	var got strings.Builder
	cfg := AgentCLIConfig{Command: bin, Model: "acme/model", ExtraArgs: "run --format json"}
	err := l.agentCLI(context.Background(), cfg, "hi", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("agent CLI: %v", err)
	}
	want := "run --format json --model acme/model hi"
	if got.String() != want {
		t.Fatalf("args = %q, want %q", got.String(), want)
	}
}

func TestAgentCLIAppendsPromptWhenTemplateOmitsIt(t *testing.T) {
	bin := fakeCLI(t, "agentcli", `printf '{"type":"text_delta","delta":"%s"}\n' "$*"
`)
	l := newLLM(newTestSettings(Config{Engine: EngineAgentCLI, AgentCLI: AgentCLIConfig{Command: bin}}))
	var got strings.Builder
	cfg := AgentCLIConfig{Command: bin, ExtraArgs: "run --format json --attach http://localhost:4096"}
	err := l.agentCLI(context.Background(), cfg, "hi", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("agent CLI: %v", err)
	}
	want := "run --format json --attach http://localhost:4096 hi"
	if got.String() != want {
		t.Fatalf("args = %q, want %q", got.String(), want)
	}
}

func TestAgentCLIPlainTextOutput(t *testing.T) {
	bin := fakeCLI(t, "agentcli", `printf '第一段\n\n第二段\n'`)
	l := newLLM(newTestSettings(Config{Engine: EngineAgentCLI, AgentCLI: AgentCLIConfig{Command: bin}}))
	var got strings.Builder
	err := l.agentCLI(context.Background(), AgentCLIConfig{Command: bin}, "hi", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("agent CLI: %v", err)
	}
	if got.String() != "第一段\n\n第二段\n" {
		t.Fatalf("plain output = %q", got.String())
	}
}

func TestAgentCLIStreamJSONDeltas(t *testing.T) {
	bin := fakeCLI(t, "agentcli", `echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}}'
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}}'
echo '{"type":"result","result":"Hello"}'
`)
	l := newLLM(newTestSettings(Config{Engine: EngineAgentCLI, AgentCLI: AgentCLIConfig{Command: bin}}))
	var got strings.Builder
	err := l.agentCLI(context.Background(), AgentCLIConfig{Command: bin}, "hi", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("agent CLI: %v", err)
	}
	// Deltas win over the final result, so the answer is not duplicated.
	if got.String() != "Hello" {
		t.Fatalf("deltas = %q", got.String())
	}
}

func TestAgentCLIResultFallback(t *testing.T) {
	bin := fakeCLI(t, "agentcli", `echo '{"type":"result","result":"整段回答"}'
`)
	l := newLLM(newTestSettings(Config{Engine: EngineAgentCLI, AgentCLI: AgentCLIConfig{Command: bin}}))
	var got strings.Builder
	err := l.agentCLI(context.Background(), AgentCLIConfig{Command: bin}, "hi", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("agent CLI: %v", err)
	}
	if got.String() != "整段回答" {
		t.Fatalf("result fallback = %q", got.String())
	}
}

func TestAgentCLIDropsControlCharacters(t *testing.T) {
	// A PDF text layer can carry U+0000 for a glyph without a Unicode
	// mapping, and a NUL byte in argv makes exec fail with EINVAL.
	bin := fakeCLI(t, "agentcli", `echo '{"type":"text_delta","delta":"ok"}'
`)
	l := newLLM(newTestSettings(Config{Engine: EngineAgentCLI, AgentCLI: AgentCLIConfig{Command: bin}}))
	var got strings.Builder
	err := l.agentCLI(context.Background(), AgentCLIConfig{Command: bin}, "E\x00Q = \u0000α\nnext\tline", func(s string) error {
		got.WriteString(s)
		return nil
	})
	if err != nil {
		t.Fatalf("agent CLI: %v", err)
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

func TestAgentCLIErrorEvent(t *testing.T) {
	bin := fakeCLI(t, "agentcli", `echo '{"type":"error","error":{"name":"UnknownError","data":{"message":"Model not found: no-such/model."}}}'
`)
	l := newLLM(newTestSettings(Config{Engine: EngineAgentCLI, AgentCLI: AgentCLIConfig{Command: bin}}))
	err := l.agentCLI(context.Background(), AgentCLIConfig{Command: bin}, "hi", func(string) error { return nil })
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

// grokSSEBody is a Responses API stream: a reasoning summary that must stay
// hidden, three answer deltas, and the closing event.
const grokSSEBody = `event: response.reasoning_summary_text.delta
data: {"type":"response.reasoning_summary_text.delta","delta":"thinking aloud"}

event: response.output_text.delta
data: {"type":"response.output_text.delta","delta":"Hello"}

event: response.output_text.delta
data: {"type":"response.output_text.delta","delta":", "}

event: response.output_text.delta
data: {"type":"response.output_text.delta","delta":"world!"}

event: response.completed
data: {"type":"response.completed","response":{"status":"completed"}}
`

func TestGrokCompleteStreams(t *testing.T) {
	var gotPath, auth, apiKey string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		auth = r.Header.Get("Authorization")
		apiKey = r.Header.Get("x-api-key")
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, grokSSEBody)
	}))
	defer srv.Close()

	var deltas []string
	err := grokCompleteMessages(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", []Message{{Role: "user", Content: "user"}}, func(s string) error {
		deltas = append(deltas, s)
		return nil
	})
	if err != nil {
		t.Fatalf("grokCompleteMessages: %v", err)
	}
	// The reasoning summary must stay hidden; only the answer deltas count.
	if got := strings.Join(deltas, ""); got != "Hello, world!" {
		t.Fatalf("deltas = %q, want %q", got, "Hello, world!")
	}
	if gotPath != "/v1/responses" {
		t.Fatalf("path = %q, want /v1/responses", gotPath)
	}
	if auth != "Bearer tok" {
		t.Fatalf("Authorization = %q, want Bearer tok", auth)
	}
	if apiKey != "" {
		t.Fatalf("x-api-key = %q, want none", apiKey)
	}
}

func TestResponsesURL(t *testing.T) {
	cases := map[string]string{
		"https://api.x.ai":              "https://api.x.ai/v1/responses",
		"https://api.x.ai/":             "https://api.x.ai/v1/responses",
		"https://api.x.ai/v1":           "https://api.x.ai/v1/responses",
		"https://api.x.ai/v1/":          "https://api.x.ai/v1/responses",
		"https://api.x.ai/v1/responses": "https://api.x.ai/v1/responses",
	}
	for base, want := range cases {
		if got := responsesURL(base); got != want {
			t.Errorf("responsesURL(%q) = %q, want %q", base, got, want)
		}
	}
}

func TestGrokCompleteAPIError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		fmt.Fprint(w, `{"error":{"message":"API key not found"}}`)
	}))
	defer srv.Close()

	err := grokCompleteMessages(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", []Message{{Role: "user", Content: "user"}}, func(string) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "API key not found") {
		t.Fatalf("err = %v, want API error with message", err)
	}
}

func TestGrokCompleteStreamError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hi\"}\n\n"+
			"data: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"message\":\"overloaded\"}}}\n\n")
	}))
	defer srv.Close()

	var got []string
	err := grokCompleteMessages(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", []Message{{Role: "user", Content: "user"}}, func(s string) error {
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

func TestGrokCompleteMessagesSendsInput(t *testing.T) {
	var body []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, grokSSEBody)
	}))
	defer srv.Close()

	err := grokCompleteMessages(context.Background(), srv.Client(), Provider{
		BaseURL: srv.URL, Token: "tok", Model: "m",
	}, "sys", []Message{
		{Role: "user", Content: "why?"},
		{Role: "assistant", Content: "because"},
		{Role: "user", Content: "and?"},
	}, func(string) error { return nil })
	if err != nil {
		t.Fatalf("grokCompleteMessages: %v", err)
	}
	var req struct {
		Input []map[string]string `json:"input"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	// The system prompt opens the input; the turns follow in order.
	if len(req.Input) != 4 {
		t.Fatalf("input = %v, want 4 entries", req.Input)
	}
	for i, role := range []string{"system", "user", "assistant", "user"} {
		if req.Input[i]["role"] != role {
			t.Errorf("input[%d].role = %q, want %q", i, req.Input[i]["role"], role)
		}
	}
	if req.Input[0]["content"] != "sys" {
		t.Errorf("input[0].content = %q", req.Input[0]["content"])
	}
	// The reader keeps its data local, so the service must not store it.
	if !strings.Contains(string(body), `"store":false`) {
		t.Errorf("body lacks store:false: %s", body)
	}
	if !strings.Contains(string(body), `"stream":true`) {
		t.Errorf("body lacks stream:true: %s", body)
	}
}

func TestCompleteEndToEndGrok(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, grokSSEBody)
	}))
	defer srv.Close()

	s := newTestSettings(Config{Providers: []Provider{{
		Name: "grok", BaseURL: srv.URL, Token: "tok", Model: "m", Protocol: ProtocolGrok,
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

func TestLLMTransportFollowsModelProxy(t *testing.T) {
	// The model's requests follow the page proxy when ModelProxy is on and
	// go direct when it is off. The decision is made per request, so a
	// change of the settings applies without rebuilding the client.
	s := newTestSettings(Config{
		ModelProxy: ModelProxyOn,
		Proxy:      ProxyConfig{Mode: proxyManual, URL: "http://127.0.0.1:7890"},
	})
	l := newLLM(s)
	tr := l.client.Transport.(*http.Transport)
	req := httptest.NewRequest("GET", "https://api.x.ai/v1/responses", nil)

	u, err := tr.Proxy(req)
	if err != nil {
		t.Fatal(err)
	}
	if u == nil || u.String() != "http://127.0.0.1:7890" {
		t.Fatalf("proxy = %v, want the page proxy", u)
	}

	s.mu.Lock()
	s.cfg.ModelProxy = ModelProxyOff
	s.mu.Unlock()
	if u, err := tr.Proxy(req); err != nil || u != nil {
		t.Fatalf("off should go direct, got proxy %v, err %v", u, err)
	}

	s.mu.Lock()
	s.cfg.ModelProxy = ModelProxyOn
	s.cfg.Proxy = ProxyConfig{Mode: proxyNone}
	s.mu.Unlock()
	if u, err := tr.Proxy(req); err != nil || u != nil {
		t.Fatalf("page proxy none should go direct, got proxy %v, err %v", u, err)
	}
}
