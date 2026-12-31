package app

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/egoist/mygo"
)

// LLM answers through an Anthropic-compatible message API, a Grok (xAI)
// Responses API or, when the Agent CLI engine is selected, a local agent CLI
// such as claude or codex.
type LLM struct {
	settings *Settings
	client   *http.Client
}

func newLLM(s *Settings) *LLM {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSHandshakeTimeout = 15 * time.Second
	// The proxy is decided per request, so a change of the settings applies
	// to the requests that follow without rebuilding the client. Model
	// requests follow the page proxy when ModelProxy is on and go out
	// directly when it is off.
	transport.Proxy = func(req *http.Request) (*url.URL, error) {
		cfg, err := s.Get()
		if err != nil {
			return nil, err
		}
		if normalizeModelProxy(cfg.ModelProxy) == ModelProxyOff {
			return nil, nil
		}
		return proxyFunc(cfg.Proxy)(req)
	}
	return &LLM{
		settings: s,
		client:   &http.Client{Timeout: 5 * time.Minute, Transport: transport},
	}
}

// Message is one turn of an ask conversation: "user" or "assistant".
type Message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// diagramRules is added to the system prompt of the ask and follow-up
// conversations. The reader draws a mermaid or SVG fence as a diagram, so a
// drawing must arrive as one of those sources rather than as text. A formula
// in a mermaid label must be delimited LaTeX, or the drawing cannot typeset
// it.
const diagramRules = " If a diagram helps, never draw it with ASCII art, box-drawing characters or a plain-text sketch. Choose mermaid for flowcharts, sequence, class, state, ER, Gantt and other node-and-edge diagrams, and inline SVG for free-form or precise layouts. Output the drawing directly as its source in a fenced code block — ```mermaid or ```svg — never as a description of it." +
	" When a mermaid node or edge label carries a mathematical formula — including subscripts, superscripts, fractions, roots, sums and Greek letters — write it as LaTeX inside the label wrapped in $$…$$, for example A[\"$$h_t$$\"] or B -->|\"$$\\frac{a}{b}$$\"|; do not leave it as bare _ or ^ text or as Unicode symbols."

// imageMarkerRules is added to the system prompt of a whole-body
// translation and the conversations that continue one. Such a text carries
// a %%LP-IMG-n%% marker wherever the body showed a picture, and the result
// card draws that picture wherever the marker lands, so a marker must
// survive the answer unmoved.
const imageMarkerRules = " The text may contain image markers in the form %%LP-IMG-1%%: each stands for a picture or diagram the body shows at that point. Keep every marker exactly as written and where it is, among the same sentences and paragraphs; never translate, split, renumber, add or drop one."

// Translate renders the selected English text into Chinese, streaming the
// result. context is the paragraph the selection sat in: it helps resolve
// pronouns and ambiguous words, but it is never translated itself.
func (l *LLM) Translate(ctx context.Context, text, context string, out *mygo.Channel[string]) error {
	const system = "You are a professional translator. The user gives a selected passage, as Markdown when the source carried formatting, and may also give the paragraph it sits in as plain-text context. Translate only the selected passage into natural, fluent Simplified Chinese. Preserve the passage's structure and inline formatting exactly: paragraph breaks, heading levels (Markdown `#` marks the source's h1, `##` its h2, and so on — keep every heading at its exact original level), bold/italic/strikethrough emphasis, inline code, fenced code blocks with their language tags, list type and nesting, blockquotes, tables, and links with their targets. Translate only prose; never translate code, URLs, link targets, identifiers or Markdown syntax. If the passage is plain text, answer in plain text. Use the surrounding paragraph only to resolve meaning, pronouns and tone; never translate, quote or repeat it. Output only the translation, without a wrapping code fence, and do not add explanations, notes or the original text. Do not show any reasoning or thinking process."
	user := "Selected text:\n\n" + text
	if context = strings.TrimSpace(context); context != "" {
		user += "\n\nSurrounding paragraph (context only; do not translate it):\n\n" + context
	}
	user += "\n\nTranslate the selected text into Chinese."
	return l.completeText(ctx, system, user, out)
}

// TranslateDocument translates the main body of a whole document. The model
// is asked to find that body itself, since the captured text still carries
// navigation, ads and other page furniture. The body's pictures arrive as
// image markers, which the translation keeps at their places.
func (l *LLM) TranslateDocument(ctx context.Context, text string, out *mygo.Channel[string]) error {
	const system = "You are a professional translator and editor. The user gives the visible content of a web page or PDF captured by a reader, as Markdown when the page carried formatting. First identify the main article body, ignoring navigation, menus, advertisements, sidebars, footers, comments, related links and other boilerplate. Then translate that main body into natural, fluent Simplified Chinese. Preserve the body's structure and inline formatting exactly: paragraph breaks, heading levels (Markdown `#` marks the source's h1, `##` its h2, and so on — keep every heading at its exact original level, and never fold a subheading into a paragraph), bold/italic/strikethrough emphasis, inline code, fenced code blocks with their language tags, list type and nesting, blockquotes, tables, and links with their targets. Translate only prose; never translate code, URLs, link targets, identifiers or Markdown syntax. If the content is plain text, answer in plain text. Output only the translated body as Markdown, without a wrapping code fence. Do not explain what you are doing or include the original text. Do not show any reasoning or thinking process." + imageMarkerRules
	return l.completeText(ctx, system, "Document text:\n\n"+text, out)
}

// AskDocument answers a question about the main body of a whole document.
func (l *LLM) AskDocument(ctx context.Context, question, text string, out *mygo.Channel[string]) error {
	const system = "You are a helpful reading assistant. The user gives the visible text of a web page or PDF and a question. First identify the main article body, ignoring navigation, menus, advertisements, sidebars, footers, comments and other boilerplate, then answer the question based on that content. If the answer is not in the document, say so plainly. Answer precisely and concisely, in the language of the question." + diagramRules
	return l.completeText(ctx, system, "Question:\n\n"+question+"\n\nDocument text:\n\n"+text, out)
}

// Ask answers the conversation about a selected text, streaming the result.
// The history is the whole conversation so far: its first user turn carries
// the selected text and the question, every later user turn a follow-up.
// Continuing a whole-body translation brings its image markers along, so
// the marker rules ride with the diagram rules.
func (l *LLM) Ask(ctx context.Context, history []Message, out *mygo.Channel[string]) error {
	const system = "You are a helpful reading assistant. The conversation starts from a selected passage or the main body of the document; the first user turn may also carry the paragraph the selection sits in as context. Use that paragraph only to understand the selected passage, never translate or quote it unless asked. Later user turns are follow-up questions about the same content. Answer precisely and concisely. Respond in the language of the user's prompt." + diagramRules + imageMarkerRules
	msgs, err := normalizeHistory(history)
	if err != nil {
		return err
	}
	cfg, err := l.settings.Get()
	if err != nil {
		return err
	}
	if cfg.Engine == EngineAgentCLI {
		return l.agentCLI(ctx, cfg.AgentCLI, conversationPrompt(system, msgs), out.Send)
	}
	p, err := l.settings.active()
	if err != nil {
		return err
	}
	return providerCompleteMessages(ctx, l.client, p, system, msgs, out.Send)
}

// conversationPrompt folds an ask conversation into one Agent CLI message,
// since the CLI call is stateless from the app's point of view.
func conversationPrompt(system string, msgs []Message) string {
	var b strings.Builder
	b.WriteString(system)
	b.WriteString("\n\nConversation so far:\n")
	for _, m := range msgs {
		role := "User"
		if m.Role == "assistant" {
			role = "Assistant"
		}
		fmt.Fprintf(&b, "\n%s:\n%s\n", role, m.Content)
	}
	b.WriteString("\nReply to the last user turn.")
	return b.String()
}

// normalizeHistory tidies and validates a conversation: it drops empty
// turns, merges neighbors of the same role, and requires a non-empty
// conversation that ends with the user's turn.
func normalizeHistory(history []Message) ([]Message, error) {
	var msgs []Message
	for _, m := range history {
		role := strings.TrimSpace(m.Role)
		content := strings.TrimSpace(m.Content)
		if role != "user" && role != "assistant" {
			return nil, fmt.Errorf("无效的对话角色: %q", m.Role)
		}
		if content == "" {
			continue
		}
		if n := len(msgs); n > 0 && msgs[n-1].Role == role {
			msgs[n-1].Content += "\n\n" + content
			continue
		}
		msgs = append(msgs, Message{Role: role, Content: content})
	}
	if len(msgs) == 0 {
		return nil, errors.New("对话为空")
	}
	if msgs[len(msgs)-1].Role != "user" {
		return nil, errors.New("对话必须以用户的提问结尾")
	}
	return msgs, nil
}

// agentEvent is one JSON line of an agent CLI's structured output. Simple
// streaming CLIs emit {type:"text_delta",delta:"..."} and {type:"error",...};
// Claude's stream-json wraps deltas as
// {type:"stream_event",event:{delta:{type:"text_delta",text:"..."}}}. Plain
// text output is passed through untouched.
type agentEvent struct {
	Type  string          `json:"type"`
	Delta json.RawMessage `json:"delta"`
	Event json.RawMessage `json:"event"`
	Error struct {
		Name    string `json:"name"`
		Message string `json:"message"`
		Data    struct {
			Message string `json:"message"`
		} `json:"data"`
	} `json:"error"`
	Message struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	} `json:"message"`
	Result  string `json:"result"`
	IsError bool   `json:"is_error"`
}

// agentCLI runs the CLI with a prompt and hands its streamed text deltas to
// send. A CLI may report failures as JSON error events while still exiting
// successfully, so both channels are checked.
func (l *LLM) agentCLI(ctx context.Context, cfg AgentCLIConfig, prompt string, send func(string) error) error {
	// Match the HTTP client's ceiling so a stalled CLI cannot run forever.
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	bin, err := resolveAgentCLI(cfg.Command)
	if err != nil {
		return err
	}
	args := agentCLIArgs(cfg, prompt)

	cmd := exec.CommandContext(ctx, bin, stripControlArgs(args)...)
	// A neutral directory keeps the reader's project (AGENTS.md, tools)
	// from shaping a translation.
	cmd.Dir = os.TempDir()
	cmd.Env = os.Environ()
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("启动 Agent CLI 失败: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("启动 Agent CLI 失败: %w", err)
	}
	scanErr := scanAgentCLI(stdout, send)
	if scanErr != nil {
		_ = cmd.Process.Kill()
	}
	waitErr := cmd.Wait()
	if scanErr != nil {
		return scanErr
	}
	if waitErr != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			if strings.TrimSpace(cfg.ExtraArgs) == "" {
				return fmt.Errorf("Agent CLI 执行失败: %s（未配置命令行参数，部分 CLI 需要指定非交互模式参数）", msg)
			}
			return fmt.Errorf("Agent CLI 执行失败: %s", msg)
		}
		if strings.TrimSpace(cfg.ExtraArgs) == "" {
			return fmt.Errorf("Agent CLI 执行失败: %w（未配置命令行参数，部分 CLI 需要指定非交互模式参数）", waitErr)
		}
		return fmt.Errorf("Agent CLI 执行失败: %w", waitErr)
	}
	return nil
}

// agentCLIArgs expands the configured argument template. {prompt} and
// {model} are substituted per token; when the template has no {prompt}, the
// prompt is appended as the last argument, which suits CLIs that take the
// prompt positionally. A configured model not referenced by {model} is passed
// with the common --model flag.
func agentCLIArgs(cfg AgentCLIConfig, prompt string) []string {
	args := splitArgs(cfg.ExtraArgs)
	usedPrompt := false
	usedModel := false
	for i, arg := range args {
		if strings.Contains(arg, "{model}") {
			usedModel = true
			arg = strings.ReplaceAll(arg, "{model}", cfg.Model)
		}
		if strings.Contains(arg, "{prompt}") {
			usedPrompt = true
			arg = strings.ReplaceAll(arg, "{prompt}", prompt)
		}
		args[i] = arg
	}
	if cfg.Model != "" && !usedModel {
		args = append(args, "--model", cfg.Model)
	}
	if !usedPrompt {
		args = append(args, prompt)
	}
	return args
}

// splitArgs splits the reader's extra CLI flags into arguments the way a
// shell would: spaces separate them, single or double quotes keep a value
// together, and a backslash escapes the next character.
func splitArgs(s string) []string {
	var args []string
	var word strings.Builder
	inWord := false
	var quote rune
	escaped := false
	for _, r := range s {
		switch {
		case escaped:
			word.WriteRune(r)
			escaped = false
		case quote != 0:
			if r == quote {
				quote = 0
			} else if r == '\\' && quote == '"' {
				escaped = true
			} else {
				word.WriteRune(r)
			}
		case r == '\\':
			escaped, inWord = true, true
		case r == '\'' || r == '"':
			quote, inWord = r, true
		case unicode.IsSpace(r):
			if inWord {
				args = append(args, word.String())
				word.Reset()
				inWord = false
			}
		default:
			word.WriteRune(r)
			inWord = true
		}
	}
	if inWord {
		args = append(args, word.String())
	}
	return args
}

// stripControlArgs removes the control characters argv cannot carry. A NUL
// byte anywhere in an argument makes exec fail with EINVAL ("fork/exec …
// invalid argument"), and a PDF's text layer introduces one whenever a glyph
// has no Unicode mapping. Tabs and newlines stay: they are prompt layout.
func stripControlArgs(args []string) []string {
	out := make([]string, len(args))
	for i, arg := range args {
		out[i] = strings.Map(func(r rune) rune {
			if r == '\n' || r == '\t' || !unicode.IsControl(r) {
				return r
			}
			return -1
		}, arg)
	}
	return out
}

// scanAgentCLI reads the CLI's output and forwards text to send. Recognized
// JSONL events (text deltas/errors and Claude stream-json deltas) are
// interpreted; any other non-empty line is passed through as plain text so a
// plain-output CLI works without a wrapper. Claude's non-streaming result or
// assistant message is used as a fallback when no deltas arrived.
func scanAgentCLI(r io.Reader, send func(string) error) error {
	batch := newDeltaBatcher(send)
	defer batch.Close()

	reader := bufio.NewReaderSize(r, 64<<10)
	plain := false
	sawDelta := false
	fallback := ""
	emit := func(text string) error {
		sawDelta = true
		return batch.Add(text)
	}
	for {
		raw, readErr := reader.ReadString('\n')
		if len(raw) > 0 {
			line := strings.TrimSpace(raw)
			if line == "" {
				if plain {
					if err := batch.Add(raw); err != nil {
						return err
					}
				}
			} else {
				ev, ok := parseAgentEvent(line)
				if !ok {
					plain = true
					if err := batch.Add(raw); err != nil {
						return err
					}
				} else {
					switch ev.Type {
					case "text_delta":
						var delta string
						if json.Unmarshal(ev.Delta, &delta) == nil && delta != "" {
							if err := emit(delta); err != nil {
								return err
							}
						}
					case "stream_event":
						var inner struct {
							Type  string `json:"type"`
							Delta struct {
								Type string `json:"type"`
								Text string `json:"text"`
							} `json:"delta"`
						}
						if json.Unmarshal(ev.Event, &inner) == nil && inner.Delta.Type == "text_delta" && inner.Delta.Text != "" {
							if err := emit(inner.Delta.Text); err != nil {
								return err
							}
						}
					case "error":
						msg := ev.Error.Data.Message
						if msg == "" {
							msg = ev.Error.Message
						}
						if msg == "" {
							msg = ev.Error.Name
						}
						if msg == "" {
							msg = "Agent CLI 返回错误"
						}
						_ = batch.Close()
						return errors.New(msg)
					case "result":
						if ev.IsError && ev.Result != "" {
							_ = batch.Close()
							return errors.New(ev.Result)
						}
						if ev.Result != "" {
							fallback = ev.Result
						}
					case "assistant":
						var text strings.Builder
						for _, block := range ev.Message.Content {
							if block.Type == "text" {
								text.WriteString(block.Text)
							}
						}
						if text.Len() > 0 {
							fallback = text.String()
						}
					}
				}
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return fmt.Errorf("读取 Agent CLI 输出失败: %w", readErr)
		}
	}
	if !plain && !sawDelta && fallback != "" {
		if err := batch.Add(fallback); err != nil {
			return err
		}
	}
	return batch.Close()
}

// parseAgentEvent decodes one JSONL event line. It returns false for anything
// that is not a JSON object with a type, so it can be treated as plain text.
func parseAgentEvent(line string) (agentEvent, bool) {
	var ev agentEvent
	if json.Unmarshal([]byte(line), &ev) != nil || ev.Type == "" {
		return agentEvent{}, false
	}
	return ev, true
}

// resolveAgentCLI finds the CLI: an explicit path, or a command looked up on
// PATH. A desktop app's PATH may omit user install directories, so an
// absolute path always works.
func resolveAgentCLI(configured string) (string, error) {
	configured = strings.TrimSpace(configured)
	if configured == "" {
		return "", errors.New("请在设置中填写 Agent CLI 可执行文件路径")
	}
	if p, err := exec.LookPath(configured); err == nil {
		return p, nil
	}
	if info, err := os.Stat(configured); err == nil && !info.IsDir() {
		if abs, err := filepath.Abs(configured); err == nil {
			return abs, nil
		}
		return configured, nil
	}
	return "", fmt.Errorf("找不到 Agent CLI 可执行文件: %s", configured)
}

// completeText sends one system/user prompt through the selected engine.
func (l *LLM) completeText(ctx context.Context, system, user string, out *mygo.Channel[string]) error {
	cfg, err := l.settings.Get()
	if err != nil {
		return err
	}
	if cfg.Engine == EngineAgentCLI {
		return l.agentCLI(ctx, cfg.AgentCLI, system+"\n\n"+user, out.Send)
	}
	return l.complete(ctx, system, user, out.Send)
}

// complete posts one streaming request with a single user turn and sends the
// text deltas.
func (l *LLM) complete(ctx context.Context, system, user string, send func(string) error) error {
	p, err := l.settings.active()
	if err != nil {
		return err
	}
	return providerCompleteMessages(ctx, l.client, p, system, []Message{{Role: "user", Content: user}}, send)
}

// messagesURL joins a provider's base URL with the Messages API path,
// tolerating bases that already end in /v1.
func messagesURL(base string) string {
	base = strings.TrimSuffix(strings.TrimSpace(base), "/")
	if strings.HasSuffix(base, "/v1/messages") {
		return base
	}
	if strings.HasSuffix(base, "/v1") {
		return base + "/messages"
	}
	return base + "/v1/messages"
}

// responsesURL joins a provider's base URL with the Responses API path,
// tolerating bases that already end in /v1.
func responsesURL(base string) string {
	base = strings.TrimSuffix(strings.TrimSpace(base), "/")
	if strings.HasSuffix(base, "/v1/responses") {
		return base
	}
	if strings.HasSuffix(base, "/v1") {
		return base + "/responses"
	}
	return base + "/v1/responses"
}

// anthropicEvent is one event of the Messages API stream.
type anthropicEvent struct {
	Type  string `json:"type"`
	Delta struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"delta"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

// The page is woken by every value a Channel sends, so forwarding each token
// as its own value costs an IPC round trip and a React render per token. A
// batcher gathers deltas for a short window and sends them as one value,
// which keeps the page smooth without making the answer feel delayed.
const (
	deltaBatchBytes    = 2 << 10
	deltaBatchInterval = 50 * time.Millisecond
)

// deltaBatcher coalesces streamed text deltas into larger sends. Add appends
// to the buffer and flushes at once once it grows past deltaBatchBytes; a
// background ticker flushes whatever is pending every deltaBatchInterval.
// Close flushes the rest, so the last words of an answer are never lost.
type deltaBatcher struct {
	send   func(string) error
	sendMu sync.Mutex // keeps sends in order, one at a time

	mu      sync.Mutex
	pending strings.Builder
	err     error

	stop      chan struct{}
	done      chan struct{}
	closeOnce sync.Once
	closeErr  error
}

func newDeltaBatcher(send func(string) error) *deltaBatcher {
	b := &deltaBatcher{send: send, stop: make(chan struct{}), done: make(chan struct{})}
	go b.loop()
	return b
}

func (b *deltaBatcher) loop() {
	ticker := time.NewTicker(deltaBatchInterval)
	defer ticker.Stop()
	defer close(b.done)
	for {
		select {
		case <-b.stop:
			_ = b.flush()
			return
		case <-ticker.C:
			if err := b.flush(); err != nil {
				b.mu.Lock()
				if b.err == nil {
					b.err = err
				}
				b.mu.Unlock()
			}
		}
	}
}

// Add queues a delta, flushing early when the buffer is large enough.
func (b *deltaBatcher) Add(delta string) error {
	if delta == "" {
		return nil
	}
	b.mu.Lock()
	if b.err != nil {
		err := b.err
		b.mu.Unlock()
		return err
	}
	b.pending.WriteString(delta)
	size := b.pending.Len()
	b.mu.Unlock()
	if size >= deltaBatchBytes {
		return b.flush()
	}
	return nil
}

func (b *deltaBatcher) flush() error {
	b.sendMu.Lock()
	defer b.sendMu.Unlock()

	b.mu.Lock()
	if b.err != nil {
		err := b.err
		b.mu.Unlock()
		return err
	}
	if b.pending.Len() == 0 {
		b.mu.Unlock()
		return nil
	}
	text := b.pending.String()
	b.pending.Reset()
	b.mu.Unlock()

	if err := b.send(text); err != nil {
		b.mu.Lock()
		if b.err == nil {
			b.err = err
		}
		b.mu.Unlock()
		return err
	}
	return nil
}

// Close flushes the remaining buffer and waits for the ticker to stop. It is
// safe to call more than once.
func (b *deltaBatcher) Close() error {
	b.closeOnce.Do(func() {
		close(b.stop)
		<-b.done
		b.closeErr = b.flush()
		if b.closeErr == nil {
			b.mu.Lock()
			b.closeErr = b.err
			b.mu.Unlock()
		}
	})
	return b.closeErr
}

// anthropicCompleteMessages posts one streaming Messages API request for a
// whole conversation to p and hands every text delta to send. It returns on
// the first error.
func anthropicCompleteMessages(
	ctx context.Context,
	client *http.Client,
	p Provider,
	system string,
	msgs []Message,
	send func(string) error,
) error {
	messages := make([]map[string]string, len(msgs))
	for i, m := range msgs {
		messages[i] = map[string]string{"role": m.Role, "content": m.Content}
	}
	body, err := json.Marshal(map[string]any{
		"model":      p.Model,
		"max_tokens": 8192,
		"stream":     true,
		"system":     system,
		"messages":   messages,
	})
	if err != nil {
		return err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, messagesURL(p.BaseURL), bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("x-api-key", p.Token)
	req.Header.Set("Authorization", "Bearer "+p.Token)
	req.Header.Set("anthropic-version", "2023-06-01")

	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("请求失败: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return apiError(resp)
	}

	batch := newDeltaBatcher(send)
	defer batch.Close()

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for scanner.Scan() {
		line := scanner.Text()
		if data, ok := strings.CutPrefix(line, "data:"); ok {
			var ev anthropicEvent
			if json.Unmarshal([]byte(strings.TrimSpace(data)), &ev) != nil {
				continue
			}
			switch ev.Type {
			case "content_block_delta":
				if ev.Delta.Type == "text_delta" && ev.Delta.Text != "" {
					if err := batch.Add(ev.Delta.Text); err != nil {
						return err // the page stopped listening
					}
				}
			case "message_stop":
				return batch.Close()
			case "error":
				if ev.Error != nil {
					_ = batch.Close()
					return errors.New(ev.Error.Message)
				}
			}
		}
	}
	if err := scanner.Err(); err != nil && ctx.Err() == nil {
		return fmt.Errorf("读取响应流失败: %w", err)
	}
	return batch.Close()
}

// apiError turns a non-OK response into an error carrying the service's own
// message when the body carries one, and the raw body otherwise.
func apiError(resp *http.Response) error {
	msg, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<10))
	var e struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(msg, &e) == nil && e.Error.Message != "" {
		return fmt.Errorf("API 错误 (%s): %s", resp.Status, e.Error.Message)
	}
	return fmt.Errorf("API 错误 (%s): %s", resp.Status, strings.TrimSpace(string(msg)))
}

// grokEvent is one event of the Responses API stream. A delta event carries
// its text in Delta; the closing events carry the whole response instead,
// including the error that stopped it.
type grokEvent struct {
	Type  string `json:"type"`
	Delta string `json:"delta"`
	// Error is the failure of a standalone "error" event.
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
	// Response is the whole response the closing events carry.
	Response *struct {
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	} `json:"response"`
}

// grokCompleteMessages posts one streaming Responses API request for a whole
// conversation to p and hands every text delta to send. Reasoning summaries
// are skipped: the prompts ask the model not to show its thinking. It
// returns on the first error.
func grokCompleteMessages(
	ctx context.Context,
	client *http.Client,
	p Provider,
	system string,
	msgs []Message,
	send func(string) error,
) error {
	input := make([]map[string]string, 0, len(msgs)+1)
	input = append(input, map[string]string{"role": "system", "content": system})
	for _, m := range msgs {
		input = append(input, map[string]string{"role": m.Role, "content": m.Content})
	}
	body, err := json.Marshal(map[string]any{
		"model":  p.Model,
		"stream": true,
		// The reader keeps its data local; ask the service not to keep the
		// conversation for later retrieval either.
		"store": false,
		"input": input,
	})
	if err != nil {
		return err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, responsesURL(p.BaseURL), bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Authorization", "Bearer "+p.Token)

	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("请求失败: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return apiError(resp)
	}

	batch := newDeltaBatcher(send)
	defer batch.Close()

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for scanner.Scan() {
		line := scanner.Text()
		if data, ok := strings.CutPrefix(line, "data:"); ok {
			var ev grokEvent
			if json.Unmarshal([]byte(strings.TrimSpace(data)), &ev) != nil {
				continue
			}
			switch ev.Type {
			case "response.output_text.delta":
				if ev.Delta != "" {
					if err := batch.Add(ev.Delta); err != nil {
						return err // the page stopped listening
					}
				}
			case "response.completed":
				return batch.Close()
			case "response.incomplete", "response.failed":
				_ = batch.Close()
				if ev.Response != nil && ev.Response.Error != nil && ev.Response.Error.Message != "" {
					return errors.New(ev.Response.Error.Message)
				}
				return errors.New("Grok 响应未完成")
			case "error":
				if ev.Error != nil {
					_ = batch.Close()
					return errors.New(ev.Error.Message)
				}
			}
		}
	}
	if err := scanner.Err(); err != nil && ctx.Err() == nil {
		return fmt.Errorf("读取响应流失败: %w", err)
	}
	return batch.Close()
}

// providerCompleteMessages posts one streaming request for a whole
// conversation to p in the wire format its protocol speaks, and hands every
// text delta to send.
func providerCompleteMessages(
	ctx context.Context,
	client *http.Client,
	p Provider,
	system string,
	msgs []Message,
	send func(string) error,
) error {
	if normalizeProtocol(p.Protocol) == ProtocolGrok {
		return grokCompleteMessages(ctx, client, p, system, msgs, send)
	}
	return anthropicCompleteMessages(ctx, client, p, system, msgs, send)
}
