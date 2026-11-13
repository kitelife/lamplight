package app

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/egoist/mygo"
)

// Provider is one Anthropic-compatible LLM service.
type Provider struct {
	Name    string `json:"name"`
	BaseURL string `json:"baseUrl"`
	Token   string `json:"token"`
	Model   string `json:"model"`
}

// Where translations and answers come from.
const (
	// EngineProvider sends Translate and Ask to a configured model service.
	EngineProvider = "provider"
	// EngineLogoscode runs the local logoscode CLI instead.
	EngineLogoscode = "logoscode"
)

// LogoscodeConfig configures the logoscode CLI engine.
type LogoscodeConfig struct {
	// Command is the logoscode executable; "" finds it on PATH and in the
	// usual install locations.
	Command string `json:"command"`
	// Model is passed as -m (provider/model); "" lets logoscode choose.
	Model string `json:"model"`
}

// Config is the application configuration.
type Config struct {
	// Engine is "provider" or "logoscode"; the two are alternatives.
	Engine      string          `json:"engine"`
	Logoscode   LogoscodeConfig `json:"logoscode"`
	Providers   []Provider      `json:"providers"`
	ActiveIndex int             `json:"activeIndex"`
	// Proxy is how the reader's page requests reach the web.
	Proxy ProxyConfig `json:"proxy"`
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
	// CodeTheme is the color theme of a code block in an answer; "soft",
	// "okaidia" or "github".
	CodeTheme string `json:"codeTheme"`
}

// The reading assistant's body size, kept in the range its setting offers.
const (
	defaultResultFontSize = 13
	minResultFontSize     = 10
	maxResultFontSize     = 24
)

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

func defaultConfig() Config {
	return Config{
		Engine: EngineProvider,
		Providers: []Provider{
			{Name: "Anthropic", BaseURL: "https://api.anthropic.com", Model: "claude-sonnet-4-5"},
		},
		ActiveIndex:    0,
		Proxy:          ProxyConfig{Mode: proxySystem},
		ResultFontSize: defaultResultFontSize,
		CodeTheme:      CodeThemeSoft,
	}
}

// normalizeResultType trims the font names and keeps the size usable, so a
// hand-edited or old settings file cannot leave the cards unreadable.
func normalizeResultType(cfg *Config) {
	cfg.ResultFont = strings.TrimSpace(cfg.ResultFont)
	cfg.ResultFontFallback = strings.TrimSpace(cfg.ResultFontFallback)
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

// normalizeEngine maps an unknown or empty engine to the provider engine.
func normalizeEngine(engine string) string {
	if strings.TrimSpace(engine) == EngineLogoscode {
		return EngineLogoscode
	}
	return EngineProvider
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
		s.cfg.Logoscode.Command = strings.TrimSpace(s.cfg.Logoscode.Command)
		s.cfg.Logoscode.Model = strings.TrimSpace(s.cfg.Logoscode.Model)
		// A logoscode-only configuration carries no providers on purpose.
		if s.cfg.Engine == EngineProvider && len(s.cfg.Providers) == 0 {
			s.cfg = defaultConfig()
		}
		s.cfg.Proxy = normalizeProxy(s.cfg.Proxy)
		normalizeResultType(&s.cfg)
		s.cfg.CodeTheme = normalizeCodeTheme(s.cfg.CodeTheme)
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
	cfg.Logoscode.Command = strings.TrimSpace(cfg.Logoscode.Command)
	cfg.Logoscode.Model = strings.TrimSpace(cfg.Logoscode.Model)
	if cfg.Engine == EngineProvider && len(cfg.Providers) == 0 {
		return errors.New("至少需要一个服务商")
	}
	if len(cfg.Providers) > 0 && (cfg.ActiveIndex < 0 || cfg.ActiveIndex >= len(cfg.Providers)) {
		cfg.ActiveIndex = 0
	}
	cfg.Proxy = normalizeProxy(cfg.Proxy)
	normalizeResultType(&cfg)
	cfg.CodeTheme = normalizeCodeTheme(cfg.CodeTheme)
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
