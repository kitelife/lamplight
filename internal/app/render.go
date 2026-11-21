package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"golang.org/x/net/html"
)

// Many pages build their content with JavaScript: the HTML a plain GET
// returns is a shell with the site's stylesheets and a root element. The
// reader strips scripts, so such a page would show only its background.
// Renderer loads those pages in an offscreen window first, lets their code
// run, and reads the live DOM back, so the reader gets the finished page.
const (
	// renderText is the visible text, outside the head, a static document
	// needs to be used as fetched. Shells come back with almost none.
	renderText = 40
	// renderSettle is how long a loaded page gets before the first look,
	// for hydration and layout.
	renderSettle = 1200 * time.Millisecond
	// renderPoll is the interval between later looks, until renderWait.
	renderPoll = 250 * time.Millisecond
	renderWait = 6 * time.Second
	// renderTimeout bounds one render, window creation and loading
	// included.
	renderTimeout = 20 * time.Second
)

// Renderer renders pages in offscreen windows. One render at a time: each
// is a web view, and the reader opens one page at a time.
type Renderer struct{ mu sync.Mutex }

// Render loads rawURL in a hidden window, waits for its content to settle,
// and returns the live document's HTML, title and final URL.
func (r *Renderer) Render(ctx context.Context, rawURL string) (FetchedDoc, error) {
	return r.render(ctx, rawURL, nil)
}

// RenderAccepting is Render with a check on what the window read back: the
// page counts as loaded only once its live HTML satisfies accept. It suits
// pages that show a challenge or a shell before their real content, where
// visible text alone would end the wait too early.
func (r *Renderer) RenderAccepting(ctx context.Context, rawURL string, accept func(html string) bool) (FetchedDoc, error) {
	return r.render(ctx, rawURL, accept)
}

func (r *Renderer) render(ctx context.Context, rawURL string, accept func(html string) bool) (FetchedDoc, error) {
	if !mygo.App.IsReady() {
		return FetchedDoc{}, errors.New("render: the app is not ready")
	}
	r.mu.Lock()
	defer r.mu.Unlock()

	ctx, cancel := context.WithTimeout(ctx, renderTimeout)
	defer cancel()

	win := mygo.NewWindow(mygo.WindowOptions{
		Title:  "Lamplight",
		Width:  1280,
		Height: 900,
		Hidden: true,
		Page: mygo.PageOptions{
			// The page is someone else's: its scripts may run, so it must
			// not reach the app's bound methods. Background throttling off
			// keeps its timers running while the window is hidden.
			Untrusted:            true,
			UserAgent:            fetchUserAgent,
			BackgroundThrottling: mygo.ThrottlingOff,
		},
	})
	if win == nil || win.IsDestroyed() {
		return FetchedDoc{}, errors.New("render: cannot create the window")
	}
	defer win.Destroy()
	page := win.Page()

	// Untrusted pages may not navigate to another origin; a redirect from
	// http to https, or between the bare and www hosts, is still the page
	// the reader asked for, so allow those.
	offNav := page.OnWillNavigate(func(e *mygo.NavigateEvent) {
		if !strings.HasPrefix(strings.ToLower(e.URL), "http:") &&
			!strings.HasPrefix(strings.ToLower(e.URL), "https:") {
			e.PreventDefault()
		}
	})
	defer offNav()

	// Wait for the requested navigation to commit. about:blank, which the
	// window shows before it, is not the page: probing it would read the
	// wrong document.
	committed := make(chan struct{}, 1)
	offNavDone := page.OnDidNavigate(func(url string) {
		lower := strings.ToLower(url)
		if strings.HasPrefix(lower, "http:") || strings.HasPrefix(lower, "https:") {
			select {
			case committed <- struct{}{}:
			default:
			}
		}
	})
	defer offNavDone()

	failed := make(chan *mygo.LoadError, 1)
	offFail := page.OnDidFailLoad(func(err *mygo.LoadError) {
		select {
		case failed <- err:
		default:
		}
	})
	defer offFail()

	if err := page.LoadURL(rawURL); err != nil {
		return FetchedDoc{}, err
	}

wait:
	for {
		select {
		case <-ctx.Done():
			return FetchedDoc{}, ctx.Err()
		case err := <-failed:
			// A redirect cancels the load it replaces; that is not a
			// failure of the page.
			if !canceledLoad(err) {
				return FetchedDoc{}, err
			}
		case <-committed:
			break wait
		}
	}

	// Give hydration and the first paints a moment before the first look.
	select {
	case <-ctx.Done():
		return FetchedDoc{}, ctx.Err()
	case <-time.After(renderSettle):
	}

	deadline := time.Now().Add(renderWait)
	for {
		snap, err := snapshot(ctx, page)
		if err == nil && snap.Text >= renderText {
			html, err := evalString(ctx, page, extractScript)
			if err == nil && html != "" && (accept == nil || accept(html)) {
				return FetchedDoc{URL: snap.URL, HTML: html, Format: formatHTML, Title: snap.Title}, nil
			}
		}
		if time.Now().After(deadline) {
			if accept != nil {
				return FetchedDoc{}, errors.New("render: the page did not reach its content")
			}
			return FetchedDoc{}, errors.New("render: the page has no visible content")
		}
		select {
		case <-ctx.Done():
			return FetchedDoc{}, ctx.Err()
		case <-time.After(renderPoll):
		}
	}
}

// canceledLoad reports whether a load failed because it was canceled, as
// when a redirect replaces it.
func canceledLoad(err *mygo.LoadError) bool {
	// -999 is NSURLErrorCancelled; the other platforms word it.
	return err.Code == -999 || strings.Contains(strings.ToLower(err.Description), "cancel")
}

// pageSnapshot is what the render loop reads from the live page between
// looks: its visible text length, final URL and title.
type pageSnapshot struct {
	Text  int    `json:"text"`
	URL   string `json:"url"`
	Title string `json:"title"`
}

// snapshotScript measures the page's visible text. innerText lays the
// document out as a reader would see it, so hidden text does not count.
const snapshotScript = `JSON.stringify((function () {
  var b = document.body;
  var t = b ? (b.innerText || b.textContent || "") : "";
  return { text: t.trim().length, url: location.href, title: document.title || "" };
})())`

// extractScript serializes the live document, moving open shadow roots into
// their hosts first: outerHTML alone drops shadow trees, and the reader's
// sanitizer drops <template>, so declarative shadow DOM would vanish.
const extractScript = `(function () {
  function flatten(root) {
    var els = root.querySelectorAll("*");
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el.shadowRoot) continue;
      try {
        flatten(el.shadowRoot);
        while (el.shadowRoot.firstChild) el.appendChild(el.shadowRoot.firstChild);
      } catch (err) {}
    }
  }
  try {
    flatten(document);
    return document.documentElement.outerHTML;
  } catch (err) {
    return "";
  }
})()`

// snapshot reads the live page's visible text length, URL and title.
func snapshot(ctx context.Context, page *mygo.Page) (pageSnapshot, error) {
	raw, err := evalString(ctx, page, snapshotScript)
	if err != nil {
		return pageSnapshot{}, err
	}
	var s pageSnapshot
	if err := json.Unmarshal([]byte(raw), &s); err != nil {
		return pageSnapshot{}, err
	}
	return s, nil
}

// evalString evaluates code that answers with a string.
func evalString(ctx context.Context, page *mygo.Page, code string) (string, error) {
	v, err := page.EvalContext(ctx, code)
	if err != nil {
		return "", err
	}
	s, ok := v.(string)
	if !ok {
		return "", fmt.Errorf("render: script answered %T, not a string", v)
	}
	return s, nil
}

// needsRender reports whether a fetched document is likely to get its
// content from JavaScript, and so is worth loading again in a window.
func needsRender(body []byte, contentType string) bool {
	if !strings.Contains(strings.ToLower(contentType), "text/html") {
		return false
	}
	text, script := documentStats(body)
	// Nothing can build content without a script.
	return script && text < renderText
}

// visibleTextLen counts the characters of text a document shows, ignoring
// the contents of scripts, styles, templates and other non-text elements.
func visibleTextLen(body []byte) int {
	n, _ := documentStats(body)
	return n
}

// documentStats counts a document's visible body text, up to renderText,
// and reports whether it has a script. Head text, as the <title>, is not
// content; neither are scripts, styles, templates and the like.
func documentStats(body []byte) (text int, script bool) {
	z := html.NewTokenizer(bytes.NewReader(body))
	skip, head := 0, 0
	n := 0
	for {
		switch z.Next() {
		case html.ErrorToken:
			return n, script
		case html.StartTagToken:
			name, _ := z.TagName()
			switch string(name) {
			case "script":
				script = true
			case "head":
				head++
			}
			if skipsText(name) {
				skip++
			}
		case html.EndTagToken:
			name, _ := z.TagName()
			switch {
			case string(name) == "head" && head > 0:
				head--
			case skipsText(name) && skip > 0:
				skip--
			}
		case html.TextToken:
			if skip == 0 && head == 0 {
				n += len(bytes.TrimSpace(z.Text()))
				if n >= renderText {
					return n, script
				}
			}
		}
	}
}

func skipsText(name []byte) bool {
	switch string(name) {
	case "script", "style", "noscript", "template":
		return true
	}
	return false
}
