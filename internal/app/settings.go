package app

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/egoist/mygo"
)

// Provider is one LLM service: an Anthropic-compatible Messages API or a
// Grok (xAI) Responses API.
type Provider struct {
	Name     string `json:"name"`
	BaseURL  string `json:"baseUrl"`
	Token    string `json:"token"`
	Model    string `json:"model"`
	Protocol string `json:"protocol"`
}

// How a provider's requests are shaped on the wire.
const (
	// ProtocolAnthropic is the Anthropic Messages API, POST {base}/v1/messages.
	ProtocolAnthropic = "anthropic"
	// ProtocolGrok is the Grok (xAI) Responses API, POST {base}/v1/responses.
	ProtocolGrok = "grok"
)

// normalizeProtocol maps an unknown or empty protocol to the Anthropic one,
// so a hand-edited or old settings file keeps working.
func normalizeProtocol(protocol string) string {
	if strings.TrimSpace(protocol) == ProtocolGrok {
		return ProtocolGrok
	}
	return ProtocolAnthropic
}

// Where translations and answers come from.
const (
	// EngineProvider sends Translate and Ask to a configured model service.
	EngineProvider = "provider"
	// EngineAgentCLI runs a local agent CLI instead, such as claude or
	// codex.
	EngineAgentCLI = "agentcli"
)

// AgentCLIConfig configures the local agent CLI engine.
type AgentCLIConfig struct {
	// Command is the CLI executable; "" requires the reader to fill one in.
	Command string `json:"command"`
	// Model fills the {model} placeholder in ExtraArgs; "" leaves it empty.
	Model string `json:"model"`
	// ExtraArgs are the CLI arguments before the prompt. They may contain
	// {prompt} and {model}; when {prompt} is absent the prompt is appended as
	// the last argument.
	ExtraArgs string `json:"extraArgs"`
}

// Config is the application configuration.
type Config struct {
	// Engine is "provider" or "agentcli"; the two are alternatives.
	Engine      string         `json:"engine"`
	AgentCLI    AgentCLIConfig `json:"agentCli"`
	Providers   []Provider     `json:"providers"`
	ActiveIndex int            `json:"activeIndex"`
	// Proxy is how the reader's page requests reach the web.
	Proxy ProxyConfig `json:"proxy"`
	// Proxies lists the named proxy setups kept on file, so the manual
	// proxy can be switched as the situation calls for.
	Proxies []ProxyEntry `json:"proxies"`
	// ActiveProxy selects which entry of Proxies the manual mode uses;
	// Proxy mirrors it so the effective setting travels on its own.
	ActiveProxy int `json:"activeProxy"`
	// ModelProxy is how the model's API requests reach the net: "on" sends
	// them through the page proxy, "off" sends them out directly.
	ModelProxy string `json:"modelProxy"`
	// ExpandResults shows every reading-assistant block in full at first
	// sight; false keeps them folded until the reader opens them.
	ExpandResults bool `json:"expandResults"`
	// ResultFont is the face of a reading-assistant block's body; "" lets
	// the app's own font show through.
	ResultFont string `json:"resultFont"`
	// ResultFontFallback is tried after ResultFont, so a Chinese face can
	// cover what an English face lacks.
	ResultFontFallback string `json:"resultFontFallback"`
	// ResultFontSize is the body size of a reading-assistant block, in px.
	ResultFontSize int `json:"resultFontSize"`
	// DocFont is the face a Markdown or EPUB document's body is rendered
	// in; "" keeps the reader's own font.
	DocFont string `json:"docFont"`
	// DocFontFallback is tried after DocFont, so a Chinese face can cover
	// what an English face lacks.
	DocFontFallback string `json:"docFontFallback"`
	// DocFontSize is the body size of a Markdown or EPUB document, in px.
	DocFontSize int `json:"docFontSize"`
	// DocWidth is the width of a Markdown document's body column, in px.
	DocWidth int `json:"docWidth"`
	// CodeTheme is the color theme of a code block in an answer; "soft",
	// "okaidia" or "github".
	CodeTheme string `json:"codeTheme"`
	// Theme is the appearance of the app and its documents; "auto" follows
	// the system with the app's own palette, while "xuanmo",
	// "xuanmo-dimmed", "xuanzhi", "xuanzhi-dimmed", "canghai" and "qingci"
	// are the Inkstone flavors.
	Theme string `json:"theme"`
	// MarkStyle is how the source text of a result is marked: "block" paints
	// a colour behind it, "underline" draws a line under it.
	MarkStyle string `json:"markStyle"`
	// MarkColor is the color of that mark as "#rrggbb"; "" follows the
	// appearance's accent color.
	MarkColor string `json:"markColor"`
	// TabOrder is how the tab column lists its tabs: "time" keeps the order
	// they were opened, "type" groups them by document type.
	TabOrder string `json:"tabOrder"`
}

// The reading assistant's body size, kept in the range its setting offers.
const (
	defaultResultFontSize = 13
	minResultFontSize     = 10
	maxResultFontSize     = 24
)

// The Markdown and EPUB body size, kept in the range its setting offers.
const (
	defaultDocFontSize = 16
	minDocFontSize     = 12
	maxDocFontSize     = 30
)

// The Markdown body column, kept in the range its setting offers.
const (
	defaultDocWidth = 760
	minDocWidth     = 600
	maxDocWidth     = 1800
)

// The app appearances, plus the six Inkstone flavors.
const (
	// ThemeAuto follows the system with the app's own light/dark palette.
	ThemeAuto = "auto"
	// ThemeXuanmo is the dark ink flavor.
	ThemeXuanmo = "xuanmo"
	// ThemeXuanmoDimmed is the muted dark ink flavor.
	ThemeXuanmoDimmed = "xuanmo-dimmed"
	// ThemeXuanzhi is the warm paper light flavor.
	ThemeXuanzhi = "xuanzhi"
	// ThemeXuanzhiDimmed is the aged-paper light flavor.
	ThemeXuanzhiDimmed = "xuanzhi-dimmed"
	// ThemeCanghai is the deep-sea dark flavor.
	ThemeCanghai = "canghai"
	// ThemeQingci is the celadon light flavor.
	ThemeQingci = "qingci"
)

var knownThemes = map[string]bool{
	ThemeAuto:          true,
	ThemeXuanmo:        true,
	ThemeXuanmoDimmed:  true,
	ThemeXuanzhi:       true,
	ThemeXuanzhiDimmed: true,
	ThemeCanghai:       true,
	ThemeQingci:        true,
}

// normalizeTheme maps an unknown or empty appearance to auto.
func normalizeTheme(theme string) string {
	if knownThemes[strings.TrimSpace(theme)] {
		return strings.TrimSpace(theme)
	}
	return ThemeAuto
}

// The code highlight themes a reading-assistant block may wear.
const (
	// CodeThemeSoft is the quiet pastel set the app ships with.
	CodeThemeSoft = "soft"
	// CodeThemeOkaidia is the bright, saturated set.
	CodeThemeOkaidia = "okaidia"
	// CodeThemeGitHub is the plain, low-noise set.
	CodeThemeGitHub = "github"
)

// normalizeCodeTheme maps an unknown or empty theme to the soft one.
func normalizeCodeTheme(theme string) string {
	switch strings.TrimSpace(theme) {
	case CodeThemeOkaidia:
		return CodeThemeOkaidia
	case CodeThemeGitHub:
		return CodeThemeGitHub
	default:
		return CodeThemeSoft
	}
}

// How a selection's source text is marked in a document.
const (
	// MarkStyleBlock paints a colour block behind the text.
	MarkStyleBlock = "block"
	// MarkStyleUnderline draws a line beneath the text.
	MarkStyleUnderline = "underline"
)

// normalizeMarkStyle maps an unknown or empty style to the colour block.
func normalizeMarkStyle(style string) string {
	if strings.TrimSpace(style) == MarkStyleUnderline {
		return MarkStyleUnderline
	}
	return MarkStyleBlock
}

// markColorPattern accepts the "#rgb" and "#rrggbb" forms the color picker
// writes; anything else falls back to the appearance's accent color.
var markColorPattern = regexp.MustCompile(`^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$`)

// normalizeMarkColor keeps a valid hex color and maps anything else to "",
// which follows the appearance's accent color.
func normalizeMarkColor(color string) string {
	c := strings.TrimSpace(color)
	if !markColorPattern.MatchString(c) {
		return ""
	}
	return strings.ToLower(c)
}

// How the tab column orders its entries.
const (
	// TabOrderTime keeps the order the tabs were opened in.
	TabOrderTime = "time"
	// TabOrderType groups the tabs by document type.
	TabOrderType = "type"
)

// normalizeTabOrder maps an unknown or empty order to the open-time one.
func normalizeTabOrder(order string) string {
	if strings.TrimSpace(order) == TabOrderType {
		return TabOrderType
	}
	return TabOrderTime
}

func defaultConfig() Config {
	return Config{
		Engine: EngineProvider,
		Providers: []Provider{
			{Name: "Anthropic", BaseURL: "https://api.anthropic.com", Model: "claude-sonnet-4-5"},
		},
		ActiveIndex:    0,
		Proxy:          ProxyConfig{Mode: proxySystem},
		ModelProxy:     ModelProxyOn,
		ResultFontSize: defaultResultFontSize,
		DocFontSize:    defaultDocFontSize,
		DocWidth:       defaultDocWidth,
		CodeTheme:      CodeThemeSoft,
		Theme:          ThemeAuto,
		MarkStyle:      MarkStyleBlock,
		TabOrder:       TabOrderTime,
	}
}

// normalizeResultType trims the font names and keeps the size usable, so a
// hand-edited or old settings file cannot leave the cards unreadable.
func normalizeResultType(cfg *Config) {
	cfg.ResultFont = strings.TrimSpace(cfg.ResultFont)
	cfg.ResultFontFallback = strings.TrimSpace(cfg.ResultFontFallback)
	cfg.DocFont = strings.TrimSpace(cfg.DocFont)
	cfg.DocFontFallback = strings.TrimSpace(cfg.DocFontFallback)
	if cfg.ResultFontSize <= 0 {
		cfg.ResultFontSize = defaultResultFontSize
	}
	if cfg.ResultFontSize < minResultFontSize {
		cfg.ResultFontSize = minResultFontSize
	}
	if cfg.ResultFontSize > maxResultFontSize {
		cfg.ResultFontSize = maxResultFontSize
	}
}

// normalizeDocFontSize keeps the document body size readable, so a
// hand-edited or old settings file cannot leave it microscopic or oversized.
func normalizeDocFontSize(cfg *Config) {
	if cfg.DocFontSize <= 0 {
		cfg.DocFontSize = defaultDocFontSize
	}
	if cfg.DocFontSize < minDocFontSize {
		cfg.DocFontSize = minDocFontSize
	}
	if cfg.DocFontSize > maxDocFontSize {
		cfg.DocFontSize = maxDocFontSize
	}
}

// normalizeDocWidth keeps the Markdown body column a comfortable reading
// width, so a hand-edited or old settings file cannot stretch it past the
// screen or squeeze it to a sliver.
func normalizeDocWidth(cfg *Config) {
	if cfg.DocWidth <= 0 {
		cfg.DocWidth = defaultDocWidth
	}
	if cfg.DocWidth < minDocWidth {
		cfg.DocWidth = minDocWidth
	}
	if cfg.DocWidth > maxDocWidth {
		cfg.DocWidth = maxDocWidth
	}
}

// normalizeEngine maps an unknown or empty engine to the provider engine.
func normalizeEngine(engine string) string {
	if strings.TrimSpace(engine) == EngineAgentCLI {
		return EngineAgentCLI
	}
	return EngineProvider
}

// Whether the model's API requests go through the page proxy.
const (
	// ModelProxyOn routes the model's requests through the page proxy.
	ModelProxyOn = "on"
	// ModelProxyOff sends the model's requests out directly.
	ModelProxyOff = "off"
)

// normalizeModelProxy maps anything but "off" to "on", so a missing or
// hand-broken setting keeps the model's requests going through the proxy.
func normalizeModelProxy(modelProxy string) string {
	if strings.TrimSpace(modelProxy) == ModelProxyOff {
		return ModelProxyOff
	}
	return ModelProxyOn
}

// Settings stores and serves the application configuration.
type Settings struct {
	mu   sync.Mutex
	once sync.Once
	path string
	cfg  Config
	err  error
}

func newSettings() *Settings {
	return &Settings{}
}

// load reads the configuration once, on first use, so that nothing touches
// the file system before the app is ready.
func (s *Settings) load() error {
	s.once.Do(func() {
		dir, err := mygo.App.Path(mygo.PathUserData)
		if err != nil {
			s.err = err
			return
		}
		s.path = filepath.Join(dir, "settings.json")
		data, err := os.ReadFile(s.path)
		if errors.Is(err, os.ErrNotExist) {
			s.cfg = defaultConfig()
			return
		}
		if err != nil {
			s.err = err
			return
		}
		if json.Unmarshal(data, &s.cfg) != nil {
			s.cfg = defaultConfig()
		}
		s.cfg.Engine = normalizeEngine(s.cfg.Engine)
		s.cfg.AgentCLI.Command = strings.TrimSpace(s.cfg.AgentCLI.Command)
		s.cfg.AgentCLI.Model = strings.TrimSpace(s.cfg.AgentCLI.Model)
		s.cfg.AgentCLI.ExtraArgs = strings.TrimSpace(s.cfg.AgentCLI.ExtraArgs)
		for i := range s.cfg.Providers {
			s.cfg.Providers[i].Protocol = normalizeProtocol(s.cfg.Providers[i].Protocol)
		}
		// An agent-CLI-only configuration carries no providers on purpose.
		if s.cfg.Engine == EngineProvider && len(s.cfg.Providers) == 0 {
			s.cfg = defaultConfig()
		}
		normalizeProxyList(&s.cfg)
		s.cfg.ModelProxy = normalizeModelProxy(s.cfg.ModelProxy)
		normalizeResultType(&s.cfg)
		normalizeDocFontSize(&s.cfg)
		normalizeDocWidth(&s.cfg)
		s.cfg.CodeTheme = normalizeCodeTheme(s.cfg.CodeTheme)
		s.cfg.Theme = normalizeTheme(s.cfg.Theme)
		s.cfg.MarkStyle = normalizeMarkStyle(s.cfg.MarkStyle)
		s.cfg.MarkColor = normalizeMarkColor(s.cfg.MarkColor)
		s.cfg.TabOrder = normalizeTabOrder(s.cfg.TabOrder)
	})
	return s.err
}

// Get returns the configuration.
func (s *Settings) Get() (Config, error) {
	if err := s.load(); err != nil {
		return Config{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cfg, nil
}

// Save stores the configuration.
func (s *Settings) Save(cfg Config) error {
	if err := s.load(); err != nil {
		return err
	}
	cfg.Engine = normalizeEngine(cfg.Engine)
	cfg.AgentCLI.Command = strings.TrimSpace(cfg.AgentCLI.Command)
	cfg.AgentCLI.Model = strings.TrimSpace(cfg.AgentCLI.Model)
	cfg.AgentCLI.ExtraArgs = strings.TrimSpace(cfg.AgentCLI.ExtraArgs)
	for i := range cfg.Providers {
		cfg.Providers[i].Protocol = normalizeProtocol(cfg.Providers[i].Protocol)
	}
	if cfg.Engine == EngineProvider && len(cfg.Providers) == 0 {
		return errors.New("至少需要一个服务商")
	}
	if len(cfg.Providers) > 0 && (cfg.ActiveIndex < 0 || cfg.ActiveIndex >= len(cfg.Providers)) {
		cfg.ActiveIndex = 0
	}
	normalizeProxyList(&cfg)
	cfg.ModelProxy = normalizeModelProxy(cfg.ModelProxy)
	normalizeResultType(&cfg)
	normalizeDocFontSize(&cfg)
	normalizeDocWidth(&cfg)
	cfg.CodeTheme = normalizeCodeTheme(cfg.CodeTheme)
	cfg.Theme = normalizeTheme(cfg.Theme)
	cfg.MarkStyle = normalizeMarkStyle(cfg.MarkStyle)
	cfg.MarkColor = normalizeMarkColor(cfg.MarkColor)
	cfg.TabOrder = normalizeTabOrder(cfg.TabOrder)
	if err := validateProxy(cfg.Proxy); err != nil {
		return err
	}
	s.mu.Lock()
	s.cfg = cfg
	path := s.path
	s.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return err
	}
	// The WebView's networking is the main thread's business; point it at
	// the new proxy too, without waiting on this goroutine's locks.
	if mygo.App.IsReady() {
		mygo.RunOnMain(func() { applyWebViewProxy(cfg.Proxy) })
	}
	return nil
}

// ApplyProxy points the WebView's networking at the configured page proxy.
// It must run on the main thread.
func (s *Settings) ApplyProxy() {
	cfg, err := s.Get()
	if err != nil {
		return
	}
	applyWebViewProxy(cfg.Proxy)
}

// active returns the active provider.
func (s *Settings) active() (Provider, error) {
	if err := s.load(); err != nil {
		return Provider{}, err
	}
	if s.cfg.ActiveIndex < 0 || s.cfg.ActiveIndex >= len(s.cfg.Providers) {
		return Provider{}, errors.New("未配置可用的服务商，请先在设置中添加")
	}
	p := s.cfg.Providers[s.cfg.ActiveIndex]
	if p.BaseURL == "" || p.Token == "" || p.Model == "" {
		return Provider{}, errors.New("当前服务商配置不完整（URL / Token / Model），请先在设置中补全")
	}
	return p, nil
}
