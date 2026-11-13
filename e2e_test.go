//go:build !js

// E2E drives the real native app: the built frontend, the real Go services
// and the real webview bridge. It needs a desktop session, so it only runs
// with LAMPLIGHT_E2E=1:
//
//	LAMPLIGHT_E2E=1 go test -run TestE2E -v .
package main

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
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo"

	"lamplight/internal/app"
)

var (
	articleURL  string
	llmURL      string
	sessionSvc  *app.Session
	settingsSvc *app.Settings

	llmBodyMu   sync.Mutex
	lastLLMBody string
)

// lastLLMRequest returns the body of the most recent model request.
func lastLLMRequest() string {
	llmBodyMu.Lock()
	defer llmBodyMu.Unlock()
	return lastLLMBody
}

// emptySession is what a test without a restored session starts from; every
// window writes its own session, and the next test must not see it.
const emptySession = `{"version":1,"tabs":[],"active":0}`

const e2eArticle = `<!doctype html>
<html>
<head><title>E2E Article</title></head>
<body>
<h1>E2E Article</h1>
<p>The attention mechanism allows a model to focus on the relevant parts of the input when producing each element of the output.</p>
<p id="target">Self-attention, also known as intra-attention, relates different positions of the same sequence to build a representation of that sequence.</p>
</body>
</html>`

// e2eJSArticle starts empty and fills its body from a script, as many
// sites do: the reader must render it before saving it.
const e2eJSArticle = `<!doctype html>
<html>
<head><title>E2E Rendered Article</title></head>
<body>
<div id="root"></div>
<script>
setTimeout(function () {
  document.getElementById('root').innerHTML =
    '<h1>Rendered</h1><p id="target">JavaScript filled this paragraph before the reader saved the page.</p>';
}, 300);
</script>
</body>
</html>`

// e2eStream is a valid Anthropic SSE stream answering with Chinese text.
const e2eStream = `event: message_start
data: {"type":"message_start"}

event: content_block_delta
data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}

event: content_block_delta
data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"，"}}

event: content_block_delta
data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"世界。"}}

event: message_stop
data: {"type":"message_stop"}
`

// e2eSSE wraps text into one SSE stream.
func e2eSSE(text string) string {
	return "event: message_start\ndata: {\"type\":\"message_start\"}\n\n" +
		"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":" + strconv.Quote(text) + "}}\n\n" +
		"event: message_stop\ndata: {\"type\":\"message_stop\"}\n"
}

func TestMain(m *testing.M) {
	if os.Getenv("LAMPLIGHT_E2E") == "" {
		fmt.Println("skipping e2e tests; set LAMPLIGHT_E2E=1 to run them in a desktop session")
		os.Exit(0)
	}

	articles := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if r.URL.Path == "/js" {
			io.WriteString(w, e2eJSArticle)
			return
		}
		io.WriteString(w, e2eArticle)
	}))
	defer articles.Close()
	articleURL = articles.URL

	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" {
			http.NotFound(w, r)
			return
		}
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		llmBodyMu.Lock()
		lastLLMBody = string(body)
		llmBodyMu.Unlock()
		if !strings.Contains(string(body), "Question or instruction") && !strings.Contains(string(body), "Question:") {
			// A whole-document translation answers in Markdown, to prove the
			// card renders it instead of showing the source.
			if strings.Contains(string(body), "main article body") {
				w.Header().Set("Content-Type", "text/event-stream")
				io.WriteString(w, e2eSSE("**正文**翻译：\n\n- 第一段\n- 第二段\n\n公式 $$c^2 = a^2 + b^2$$"))
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			io.WriteString(w, e2eStream)
			return
		}
		// An ask: answer with Markdown (to exercise rich rendering), with
		// math and a mermaid diagram (to prove they render), with
		// raw-HTML vectors (to prove they are sanitized away) and the
		// conversation's turn count (to prove the history rides along).
		var req struct {
			Messages []map[string]string `json:"messages"`
		}
		_ = json.Unmarshal(body, &req)
		text := fmt.Sprintf("**你好**，世界：\n\n- 注意力\n- 序列\n\n勾股定理 $$c^2 = a^2 + b^2$$ 与 $x$，图：\n\n```mermaid\ngraph TD; A-->B;\n```\n\n（历史 %d 条）\n\n<script>alert(1)</script><img src=x onerror=alert(2)> [x](javascript:alert(3))", len(req.Messages))
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, e2eSSE(text))
	}))
	defer llm.Close()
	llmURL = llm.URL

	if _, err := os.Stat("dist/index.html"); err != nil {
		fmt.Fprintln(os.Stderr, "e2e: dist/ is missing; run: vite build")
		os.Exit(1)
	}
	mygo.SetFrontend(os.DirFS("dist"))

	docs, llmSvc, settings, session, fonts := app.New()
	mygo.Bind(docs)
	mygo.Bind(llmSvc)
	mygo.Bind(settings)
	mygo.Bind(session)
	mygo.Bind(fonts)
	sessionSvc = session

	mygo.App.OnWindowAllClosed(func() {})

	code := 1
	mygo.App.WhenReady(func() {
		go func() {
			// A session an earlier run left behind would replace the start
			// view the tests begin with.
			if err := session.Save(emptySession); err != nil {
				fmt.Fprintln(os.Stderr, "e2e: clearing the session:", err)
			}
			// A complete provider, so translate works without the settings UI.
			if err := settings.Save(app.Config{
				Providers: []app.Provider{{
					Name: "e2e-mock", BaseURL: llmURL, Token: "e2e-token", Model: "e2e-model",
				}},
				ActiveIndex: 0,
			}); err != nil {
				fmt.Fprintln(os.Stderr, "e2e: saving settings:", err)
			}
			code = m.Run()
			mygo.App.Quit()
		}()
	})
	if err := mygo.App.Run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(code)
}

// waitFor polls the page until expr is true, then returns.
func waitFor(t testing.TB, p *mygo.Page, expr string) {
	t.Helper()
	deadline := time.Now().Add(45 * time.Second)
	check := "!!(" + expr + ")"
	var lastErr error
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		v, err := p.EvalContext(ctx, check)
		cancel()
		lastErr = err
		if err == nil && v == true {
			return
		}
		if time.Now().After(deadline) {
			state, _ := p.EvalContext(context.Background(), "location.href + ' | ' + document.readyState")
			errs, _ := p.EvalContext(context.Background(), "(window.__errs||[]).join(' // ')")
			dump, _ := p.EvalContext(context.Background(), `(() => {
				const lp = JSON.stringify(window.__lp || null);
				const hit = window.__hit || '?';
				const probe = window.__probe === undefined ? '?' : window.__probe;
				const f = document.querySelector('iframe');
				if (!f) return 'dump: no iframe; lp=' + lp + '; hit=' + hit;
				let d = null, access = 'ok';
				try { d = f.contentDocument } catch (e) { access = 'threw: ' + e }
				if (!d) return 'dump: iframe ' + access + ', doc ' + String(d) + '; sandbox=' + f.getAttribute('sandbox') + '; lpReady=' + (f.dataset.lpReady || 'none') + '; lp=' + lp + '; hit=' + hit + '; probe=' + probe;
				const sel = f.contentWindow && f.contentWindow.getSelection();
				const r = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).getBoundingClientRect() : null;
				return 'dump: iframe ' + access + '; readyState=' + d.readyState +
					'; sandbox=' + f.getAttribute('sandbox') + '; lpReady=' + (f.dataset.lpReady || 'none') +
					'; base=' + !!d.querySelector('base[href]') + '; target=' + !!d.getElementById('target') +
					'; relay=' + !!d.querySelector('script') +
					'; sel collapsed=' + (sel ? sel.isCollapsed : 'n/a') + ', ranges=' + (sel ? sel.rangeCount : -1) +
					', text=' + (sel ? JSON.stringify(sel.toString().slice(0, 30)) : 'n/a') +
					', rect=' + (r ? (r.width + 'x' + r.height) : 'n/a') +
					'; lp=' + lp + '; hit=' + hit + '; probe=' + probe;
			})()`)
			t.Fatalf("e2e: %s never became true; page: %v; errors: %v; %v; last err: %v", expr, state, errs, dump, lastErr)
		}
		time.Sleep(30 * time.Millisecond)
	}
}

// eval runs a script in the page and fails the test on error.
func eval(t testing.TB, p *mygo.Page, code string) {
	t.Helper()
	if _, err := p.Eval(code); err != nil {
		t.Fatalf("e2e: eval failed: %v: %s", err, code)
	}
}

// pageErrors returns the errors the page collected.
func pageErrors(t testing.TB, p *mygo.Page) string {
	t.Helper()
	s, err := mygo.EvalAs[string](p, "(window.__errs||[]).join(' // ')")
	if err != nil {
		return "could not read page errors: " + err.Error()
	}
	return s
}

// newE2EWindow opens a window with no stored session, so a test starts at
// the start view whatever an earlier test left behind.
func newE2EWindow(t *testing.T) *mygo.Window {
	t.Helper()
	return newE2EWindowWithSession(t, emptySession)
}

// newE2EWindowWithSession opens a window that restores session on load.
func newE2EWindowWithSession(t *testing.T, session string) *mygo.Window {
	t.Helper()
	if err := sessionSvc.Save(session); err != nil {
		t.Fatalf("e2e: saving the session: %v", err)
	}
	w := mygo.NewWindow(mygo.WindowOptions{
		URL: "/",
		// Hidden: the test drives the page through Eval, no user needs it.
		Hidden: true,
		Title:  "lamplight-e2e",
		Page:   mygo.PageOptions{BackgroundThrottling: mygo.ThrottlingOff},
	})
	t.Cleanup(w.Destroy)
	p := w.Page()

	// Collect page errors as soon as the page answers, before driving it.
	waitFor(t, p, `document.readyState === 'complete' || document.readyState === 'interactive'`)
	eval(t, p, `window.__errs = [];
		window.addEventListener('error', e => __errs.push('error: ' + e.message + ' @ ' + (e.filename||'') + ':' + e.lineno));
		window.addEventListener('unhandledrejection', e => __errs.push('rejection: ' + String((e.reason && e.reason.message) || e.reason)));`)
	return w
}

// clickButton clicks the first button whose trimmed text equals text, with
// the full pointer and mouse event sequence a real press produces. It also
// records what elementFromPoint finds at the button's center, so a
// hit-testing failure (the click landing on the iframe below) shows up in
// the waitFor dump.
func clickButton(t testing.TB, p *mygo.Page, text string) {
	t.Helper()
	eval(t, p, fmt.Sprintf(`(() => {
		const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === %q);
		if (!btn) throw new Error('button not found: ' + %q);
		const r = btn.getBoundingClientRect();
		const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
		const hit = document.elementFromPoint(cx, cy);
		window.__hit = hit ? hit.tagName + '.' + String(hit.className) : 'none';
		const o = {bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy};
		const po = {...o, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0};
		btn.dispatchEvent(new PointerEvent('pointerdown', po));
		btn.dispatchEvent(new MouseEvent('mousedown', o));
		btn.dispatchEvent(new PointerEvent('pointerup', po));
		btn.dispatchEvent(new MouseEvent('mouseup', o));
		btn.dispatchEvent(new MouseEvent('click', o));
	})()`, text, text))
}

// e2eFrameReady reports when the reader iframe is wired and its document
// has the test target paragraph.
func e2eFrameReady(targetSel string) string {
	return fmt.Sprintf(`(() => {
		const f = document.querySelector('iframe');
		return !!f && f.dataset.lpReady === '1' && !!f.contentDocument && !!f.contentDocument.querySelector(%q);
	})()`, targetSel)
}

// e2eProbe measures whether this engine delivers events dispatched inside a
// sandboxed srcdoc frame to listeners the parent attached to its document —
// WebKit does not, which is why the page relays its events itself. The
// result lands in the waitFor dump as probe=.
func e2eProbe(t testing.TB, p *mygo.Page) {
	t.Helper()
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument;
		let n = 0;
		const probe = () => n++;
		d.addEventListener('lp-probe', probe);
		d.body.dispatchEvent(new f.contentWindow.Event('lp-probe', {bubbles: true}));
		d.removeEventListener('lp-probe', probe);
		window.__probe = n;
	})()`)
}

// TestE2EReadTranslate drives the whole reading flow of the real app:
// open a page, select a paragraph, translate it, and watch the answer
// stream into the results pane while the source is marked in the page.
func TestE2EReadTranslate(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	// The start view is up.
	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)

	// Open the article.
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))

	// The iframe is up and wired.
	waitFor(t, p, e2eFrameReady("#target"))
	e2eProbe(t, p)

	// Select the target paragraph.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.getElementById('target');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)

	// The selection toolbar shows.
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '翻译')`)

	// Translate.
	clickButton(t, p, "翻译")

	// The results pane opens with a card, the answer streams in.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && /你好，世界。/.test(card.innerText);
	})()`)

	// The source is marked in the page.
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelectorAll('mark.lp-mark').length >= 1`)

	// The stream finished.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && /世界。/.test(card.innerText);
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ERenderedPage opens a page whose body a script fills: the reader
// must load it in a hidden window first, then show the rendered content.
func TestE2ERenderedPage(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL+"/js"))

	waitFor(t, p, e2eFrameReady("#target"))
	waitFor(t, p, `document.querySelector('iframe').contentDocument.getElementById('target').innerText.indexOf('JavaScript') >= 0`)

	// The script tag that built the page is gone from the saved copy; only
	// the relay script remains.
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelectorAll('script').length === 1`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ELocalHTML opens a local HTML file whose stylesheet sits beside
// it: the reader must serve that directory so the page keeps its styles.
// Its KaTeX script is stripped like every other one, so the reader itself
// must render the formulas it leaves behind.
func TestE2ELocalHTML(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	dir := t.TempDir()
	page := filepath.Join(dir, "local.html")
	if err := os.WriteFile(page, []byte(`<!doctype html>
<html>
<head>
<title>Local Doc</title>
<link rel="stylesheet" href="style.css">
<script defer src="katex/katex.min.js"></script>
<script>
window.MathJax = { tex: { macros: { bc: ["{\\color{my-blue} #1}", 1], v: "\\mathbf{v}" } } };
MathJax.Extension["TeX/color"].colors["my-blue"] = '#306693';
</script>
</head>
<body>
<p id="target">A local paragraph with its own stylesheet.</p>
<p id="math">Pythagoras: $a^2 + b^2 = c^2$.</p>
<p id="macro">Page macro: $\v_\bc{t}$.</p>
</body>
</html>`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "style.css"), []byte(`#target { color: rgb(1, 2, 3) }`), 0o644); err != nil {
		t.Fatal(err)
	}

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, page))

	waitFor(t, p, e2eFrameReady("#target"))
	// The local stylesheet loaded through the loopback directory server.
	waitFor(t, p, `getComputedStyle(document.querySelector('iframe').contentDocument.getElementById('target')).color === 'rgb(1, 2, 3)'`)
	// The formula is KaTeX markup, not the raw LaTeX the page was saved with.
	waitFor(t, p, `(() => {
		const m = document.querySelector('iframe').contentDocument.getElementById('math');
		return !!m && !!m.querySelector('.katex') && !m.innerText.includes('$');
	})()`)
	// The page's own TeX macro, defined in a script the reader strips, still
	// reaches KaTeX from the saved configuration instead of erroring in red.
	waitFor(t, p, `(() => {
		const m = document.querySelector('iframe').contentDocument.getElementById('macro');
		return !!m && !!m.querySelector('.katex') && !m.querySelector('.katex-error');
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ERestoredSession starts from a session saved by an earlier run: the
// document reloads from its URL and the result, with its mark, comes back.
func TestE2ERestoredSession(t *testing.T) {
	text := "Self-attention, also known as intra-attention, relates different positions of the same sequence to build a representation of that sequence."
	session := fmt.Sprintf(`{"version":1,"active":0,"tabs":[{"kind":"html","title":"E2E Article","url":%q,"source":"web","split":true,"splitWidth":440,"results":[{"id":9001,"kind":"translate","sourceText":%q,"content":"自注意力：同一序列不同位置之间的关系。","status":"done"}]}]}`, articleURL, text)
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	waitFor(t, p, e2eFrameReady("#target"))
	// The saved result card came back, folded by default.
	waitFor(t, p, `document.querySelector('article button[aria-expanded="false"]') !== null`)
	waitFor(t, p, `document.querySelector('article').innerText.indexOf('自注意力') < 0`)
	eval(t, p, `document.querySelector('article button[aria-expanded="false"]').click()`)
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && card.innerText.indexOf('自注意力') >= 0;
	})()`)
	// The mark was found again in the reloaded page.
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark[data-lp-id="9001"]') !== null`)

	// Fold the card again, then click its mark: the card opens for the reader.
	eval(t, p, `document.querySelector('article button[aria-expanded="true"]').click()`)
	waitFor(t, p, `document.querySelector('article button[aria-expanded="false"]') !== null`)
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const m = f.contentDocument.querySelector('mark.lp-mark[data-lp-id="9001"]');
		m.dispatchEvent(new f.contentWindow.MouseEvent('click', {bubbles: true}));
	})()`)
	waitFor(t, p, `document.querySelector('article button[aria-expanded="true"]') !== null`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ERecentDocument opens the home page with a saved recent document:
// the list shows it, and a click brings back the document, its result and
// its mark.
func TestE2ERecentDocument(t *testing.T) {
	text := "Self-attention, also known as intra-attention, relates different positions of the same sequence to build a representation of that sequence."
	session := fmt.Sprintf(`{"version":1,"tabs":[],"active":0,"recent":[{"kind":"html","title":"E2E Article","url":%q,"source":"web","split":true,"splitWidth":440,"updatedAt":%d,"results":[{"id":9002,"kind":"translate","sourceText":%q,"content":"最近阅读的内容。","status":"done"}]}]}`, articleURL, time.Now().UnixMilli(), text)
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	// The home page lists the document.
	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.indexOf('E2E Article') >= 0)`)

	// Clicking it opens the document with its context.
	eval(t, p, `[...document.querySelectorAll('button')].find(b => b.textContent.indexOf('E2E Article') >= 0).click()`)
	waitFor(t, p, e2eFrameReady("#target"))
	waitFor(t, p, `document.querySelector('article button[aria-expanded="false"]') !== null`)
	eval(t, p, `document.querySelector('article button[aria-expanded="false"]').click()`)
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && card.innerText.indexOf('最近阅读的内容') >= 0;
	})()`)
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark[data-lp-id]') !== null`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ERecentRemoval clears an unopened document from the home list and
// the history panel.
func TestE2ERecentRemoval(t *testing.T) {
	session := fmt.Sprintf(`{"version":1,"tabs":[],"active":0,"recent":[{"kind":"html","title":"E2E Removable","url":%q,"source":"web","split":false,"splitWidth":440,"updatedAt":%d,"results":[]}]}`,
		articleURL, time.Now().UnixMilli())
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.indexOf('E2E Removable') >= 0)`)
	waitFor(t, p, `document.querySelector('button[aria-label="从最近阅读中移除"]') !== null`)
	eval(t, p, `document.querySelector('button[aria-label="从最近阅读中移除"]').click()`)
	waitFor(t, p, `!document.body.innerText.includes('最近阅读')`)

	// The history panel shares the list and is empty too.
	eval(t, p, `document.querySelector('button[aria-label="阅读历史"]').click()`)
	waitFor(t, p, `(() => {
		const panel = document.querySelector('aside[aria-label="阅读历史"]');
		return !!panel && panel.innerText.indexOf('还没有阅读记录') >= 0;
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ELogoscodeEngine switches the answer engine to a fake logoscode
// CLI and drives both Translate and Ask through it.
func TestE2ELogoscodeEngine(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake CLI is a shell script")
	}
	script := filepath.Join(t.TempDir(), "logoscode")
	body := `#!/bin/sh
case "$*" in
  *"Question or instruction"*)
    echo '{"type":"text_delta","delta":"来自 logoscode 的回答。"}'
    ;;
  *)
    echo '{"type":"text_delta","delta":"来自 logoscode 的译文。"}'
    ;;
esac
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatalf("writing the fake CLI: %v", err)
	}
	if err := settingsSvc.Save(app.Config{
		Engine:    app.EngineLogoscode,
		Logoscode: app.LogoscodeConfig{Command: script},
	}); err != nil {
		t.Fatalf("saving logoscode settings: %v", err)
	}
	t.Cleanup(func() {
		_ = settingsSvc.Save(app.Config{
			Providers: []app.Provider{{
				Name: "e2e-mock", BaseURL: llmURL, Token: "e2e-token", Model: "e2e-model",
			}},
			ActiveIndex: 0,
		})
	})

	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Translate through the CLI.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.querySelector('p');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '翻译')`)
	clickButton(t, p, "翻译")
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="translate"]');
		return !!card && card.innerText.indexOf('来自 logoscode 的译文') >= 0;
	})()`)

	// Ask through the CLI, with the conversation in the prompt.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.querySelector('p');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim().startsWith('Ask'))`)
	clickButton(t, p, "Ask…")
	waitFor(t, p, `!!document.querySelector('textarea')`)
	eval(t, p, `(() => {
		const ta = document.querySelector('textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '解释一下');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "提交")
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="ask"]');
		return !!card && card.innerText.indexOf('来自 logoscode 的回答') >= 0;
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EDocumentMenu right-clicks a document, translates its whole body and
// asks a question about it through the same menu.
func TestE2EDocumentMenu(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Right-click the article body: the document menu offers whole-body actions.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		d.querySelector('p').dispatchEvent(new w.MouseEvent('contextmenu', {
			bubbles: true, cancelable: true, clientX: 20, clientY: 20,
		}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('[role="menu"] button')].some(b => b.textContent.trim() === '正文翻译')`)
	clickButton(t, p, "正文翻译")

	// The whole body becomes one document-scoped card, with its Markdown
	// rendered as HTML.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="translate"]');
		if (!card) return false;
		if (card.innerText.indexOf('正文翻译') < 0) return false;
		if (!/正文 · \d+ 字/.test(card.innerText)) return false;
		const rich = card.querySelector('[data-lp-rich]');
		return !!rich && !!rich.querySelector('strong') && !!rich.querySelector('.katex');
	})()`)

	// A result collapses and expands from its header.
	eval(t, p, `document.querySelector('article[data-lp-kind="translate"] button[aria-expanded="true"]').click()`)
	waitFor(t, p, `!document.querySelector('article[data-lp-kind="translate"] [data-lp-rich]')`)
	eval(t, p, `document.querySelector('article[data-lp-kind="translate"] button[aria-expanded="false"]').click()`)
	waitFor(t, p, `!!document.querySelector('article[data-lp-kind="translate"] [data-lp-rich]')`)

	// Ask about the same body: the question goes with the document text.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		d.querySelector('p').dispatchEvent(new w.MouseEvent('contextmenu', {
			bubbles: true, cancelable: true, clientX: 20, clientY: 20,
		}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('[role="menu"] button')].some(b => b.textContent.trim().startsWith('正文问答'))`)
	clickButton(t, p, "正文问答…")
	waitFor(t, p, `document.querySelector('[role="menu"] textarea') !== null`)
	eval(t, p, `(() => {
		const ta = document.querySelector('[role="menu"] textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '这篇文章讲什么？');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "提交")

	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="ask"]');
		return !!card && card.innerText.indexOf('正文问答') >= 0 && card.innerText.indexOf('历史 1 条') >= 0;
	})()`)
	body := lastLLMRequest()
	for _, want := range []string{"Document text", "Question:", "这篇文章讲什么"} {
		if !strings.Contains(body, want) {
			t.Errorf("document question misses %q: %s", want, body)
		}
	}

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ETranslateFollowup follows up on a translation: the model receives
// the source text, the translation and the new question as one conversation.
func TestE2ETranslateFollowup(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Select and translate.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.querySelector('p');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '翻译')`)
	clickButton(t, p, "翻译")
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="translate"]');
		return !!card && card.innerText.indexOf('你好，世界。') >= 0;
	})()`)

	// A translation has its own follow-up trigger; the field is hidden
	// until it is asked for.
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '追问')`)
	clickButton(t, p, "追问")
	waitFor(t, p, `document.querySelector('article[data-lp-kind="translate"] textarea') !== null`)
	eval(t, p, `(() => {
		const ta = document.querySelector('article[data-lp-kind="translate"] textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '继续解释');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "发送")

	// The follow-up nests in the translation's own card. The mock answers
	// with its message count: source + translation + question.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="translate"]');
		if (!card) return false;
		const rich = card.querySelectorAll('[data-lp-rich]');
		return rich.length === 1 && rich[0].innerText.indexOf('历史 3 条') >= 0;
	})()`)

	body := lastLLMRequest()
	for _, want := range []string{"Translate this text into Chinese", "你好，世界。", "继续解释"} {
		if !strings.Contains(body, want) {
			t.Errorf("follow-up request misses %q: %s", want, body)
		}
	}

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2ENote writes a remark on a selection: the card carries the note,
// the source is marked, and no model call is involved.
func TestE2ENote(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Select the first paragraph and open the note form.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.querySelector('p');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '标记')`)
	clickButton(t, p, "标记")

	// Write the remark and save it.
	waitFor(t, p, `!!document.querySelector('textarea')`)
	eval(t, p, `(() => {
		const ta = document.querySelector('textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '注意力机制的关键点，稍后再看。');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "保存")

	// The card holds the remark at once: no streaming, no follow-up box.
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="note"]');
		if (!card) return false;
		if (card.innerText.indexOf('注意力机制的关键点') < 0) return false;
		if (card.querySelector('textarea')) return false;
		if (card.querySelector('.katex')) return false;
		return true;
	})()`)
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark[data-lp-id]') !== null`)

	// The saved note can be edited in place, and the card follows.
	clickButton(t, p, "编辑")
	waitFor(t, p, `document.querySelector('article[data-lp-kind="note"] textarea') !== null`)
	eval(t, p, `(() => {
		const ta = document.querySelector('article[data-lp-kind="note"] textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '注意力机制的关键点：稍后再看，补充并行计算。');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "保存")
	waitFor(t, p, `(() => {
		const card = document.querySelector('article[data-lp-kind="note"]');
		return !!card && card.innerText.indexOf('补充并行计算') >= 0 && !card.querySelector('textarea');
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EHistoryPanel expands the right history column: it starts
// collapsed, lists every document newest first, and a click restores the
// context a record was saved with.
func TestE2EHistoryPanel(t *testing.T) {
	text := "Self-attention, also known as intra-attention, relates different positions of the same sequence to build a representation of that sequence."
	now := time.Now().UnixMilli()
	older := time.Now().Add(-2 * time.Hour).UnixMilli()
	session := fmt.Sprintf(`{"version":1,"tabs":[],"active":0,"recent":[
		{"kind":"html","title":"Newest Doc","url":%q,"source":"web","split":false,"splitWidth":440,"updatedAt":%d,"results":[]},
		{"kind":"html","title":"Oldest Doc","url":%q,"source":"web","split":true,"splitWidth":440,"updatedAt":%d,"results":[{"id":9003,"kind":"translate","sourceText":%q,"content":"历史内容。","status":"done"}]}
	]}`, articleURL+"/new", now, articleURL, older, text)
	w := newE2EWindowWithSession(t, session)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	// Collapsed by default.
	waitFor(t, p, `document.querySelector('aside[aria-label="阅读历史"]') === null`)

	// Expanding lists every record, newest first.
	eval(t, p, `document.querySelector('button[aria-label="阅读历史"]').click()`)
	waitFor(t, p, fmt.Sprintf(`(() => {
		const items = [...document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]')];
		return items.length === 2 && items[0].title === %q && items[1].title === %q;
	})()`, articleURL+"/new", articleURL))

	// Both records are unopened, so both can be cleared; removing the
	// newest leaves the older one.
	waitFor(t, p, `document.querySelectorAll('aside[aria-label="阅读历史"] button[aria-label="从阅读历史中移除"]').length === 2`)
	eval(t, p, `document.querySelectorAll('aside[aria-label="阅读历史"] button[aria-label="从阅读历史中移除"]')[0].click()`)
	waitFor(t, p, fmt.Sprintf(`(() => {
		const items = [...document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]')];
		return items.length === 1 && items[0].title === %q;
	})()`, articleURL))

	// Clicking the remaining record brings back its document, result and mark.
	eval(t, p, `[...document.querySelectorAll('aside[aria-label="阅读历史"] li > button[data-lp-history-item]')][0].click()`)
	waitFor(t, p, e2eFrameReady("#target"))
	waitFor(t, p, `document.querySelector('article button[aria-expanded="false"]') !== null`)
	eval(t, p, `document.querySelector('article button[aria-expanded="false"]').click()`)
	waitFor(t, p, `(() => {
		const card = document.querySelector('article');
		return !!card && card.innerText.indexOf('历史内容') >= 0;
	})()`)
	waitFor(t, p, `document.querySelector('iframe').contentDocument.querySelector('mark.lp-mark[data-lp-id]') !== null`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}

// TestE2EAsk drives the ask flow: select, prompt, submit, answer.
func TestE2EAsk(t *testing.T) {
	w := newE2EWindow(t)
	p := w.Page()

	waitFor(t, p, `document.querySelector('input[aria-label="文档地址"]')`)
	eval(t, p, fmt.Sprintf(`(() => {
		const input = document.querySelector('input[aria-label="文档地址"]');
		const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		set.call(input, %q);
		input.dispatchEvent(new Event('input', {bubbles: true}));
		input.closest('form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
	})()`, articleURL))
	waitFor(t, p, e2eFrameReady("p"))
	e2eProbe(t, p)

	// Select the first paragraph and open the ask form.
	eval(t, p, `(() => {
		const f = document.querySelector('iframe');
		const d = f.contentDocument, w = f.contentWindow;
		const para = d.querySelector('p');
		const range = d.createRange();
		range.selectNodeContents(para);
		const sel = w.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		para.dispatchEvent(new w.MouseEvent('mouseup', {bubbles: true}));
	})()`)
	waitFor(t, p, `[...document.querySelectorAll('button')].some(b => b.textContent.trim().startsWith('Ask'))`)
	clickButton(t, p, "Ask…")

	// Fill the prompt and submit.
	waitFor(t, p, `!!document.querySelector('textarea')`)
	eval(t, p, `(() => {
		const ta = document.querySelector('textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '用一句话解释');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "提交")

	// The answer streams in and renders as rich HTML: the Markdown of the
	// mock answer becomes strong and list markup, the math renders as
	// KaTeX, the mermaid fence becomes a diagram container, and the
	// raw-HTML vectors it carried are sanitized away.
	waitFor(t, p, `(() => {
		const cards = document.querySelectorAll('article[data-lp-kind="ask"]');
		if (cards.length !== 1) return false;
		const c = cards[0];
		if (!c.querySelector('[data-lp-rich] strong')) return false;
		if (!/你好/.test(c.querySelector('[data-lp-rich] strong').textContent)) return false;
		if (c.querySelectorAll('[data-lp-rich] li').length !== 2) return false;
		if (!c.querySelector('[data-lp-rich] .katex')) return false;
		if (!c.querySelector('[data-lp-mermaid]')) return false;
		const html = c.querySelector('[data-lp-rich]').innerHTML;
		return !/<script/i.test(html) && !/onerror/i.test(html) && !/javascript:/i.test(html);
	})()`)

	// The follow-up trigger sits on the session's last card; the field is
	// hidden until it is asked for.
	waitFor(t, p, `(() => {
		return [...document.querySelectorAll('article')].filter(c =>
			[...c.querySelectorAll('button')].some(b => b.textContent.trim() === '追问')
		).length === 1;
	})()`)
	clickButton(t, p, "追问")
	waitFor(t, p, `document.querySelector('article textarea') !== null`)
	eval(t, p, `(() => {
		const ta = document.querySelector('article textarea');
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
		set.call(ta, '继续解释');
		ta.dispatchEvent(new Event('input', {bubbles: true}));
	})()`)
	clickButton(t, p, "发送")

	// The follow-up streams into the same card, with the whole history
	// riding along (3 turns: question, answer, follow-up), not a new card.
	waitFor(t, p, `(() => {
		const cards = document.querySelectorAll('article[data-lp-kind="ask"]');
		if (cards.length !== 1) return false;
		const rich = cards[0].querySelectorAll('[data-lp-rich]');
		if (rich.length !== 2) return false;
		const follow = rich[1];
		if (!/历史 3 条/.test(follow.innerText)) return false;
		if (!follow.querySelector('.katex')) return false;
		if (!follow.querySelector('[data-lp-mermaid]')) return false;
		const html = follow.innerHTML;
		return !/<script/i.test(html) && !/onerror/i.test(html) && !/javascript:/i.test(html);
	})()`)

	if errs := pageErrors(t, p); errs != "" {
		t.Fatalf("e2e: page errors: %s", errs)
	}
}
