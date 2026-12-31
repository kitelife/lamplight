package app

import "testing"

func TestNormalizeResultType(t *testing.T) {
	cfg := Config{
		ResultFont:         " Georgia ",
		ResultFontFallback: " PingFang SC ",
		DocFont:            " Songti SC ",
		DocFontFallback:    " Georgia ",
	}
	normalizeResultType(&cfg)
	if cfg.ResultFont != "Georgia" || cfg.ResultFontFallback != "PingFang SC" {
		t.Fatalf("font names were not trimmed: %+v", cfg)
	}
	if cfg.DocFont != "Songti SC" || cfg.DocFontFallback != "Georgia" {
		t.Fatalf("document font names were not trimmed: %+v", cfg)
	}
	if cfg.ResultFontSize != defaultResultFontSize {
		t.Fatalf("missing size = %d, want %d", cfg.ResultFontSize, defaultResultFontSize)
	}

	cfg = Config{ResultFontSize: 100}
	normalizeResultType(&cfg)
	if cfg.ResultFontSize != maxResultFontSize {
		t.Fatalf("large size = %d, want %d", cfg.ResultFontSize, maxResultFontSize)
	}

	cfg = Config{ResultFontSize: 1}
	normalizeResultType(&cfg)
	if cfg.ResultFontSize != minResultFontSize {
		t.Fatalf("small size = %d, want %d", cfg.ResultFontSize, minResultFontSize)
	}

	if got := defaultConfig().ResultFontSize; got != defaultResultFontSize {
		t.Fatalf("default size = %d, want %d", got, defaultResultFontSize)
	}
}

func TestNormalizeDocWidth(t *testing.T) {
	for _, c := range []struct {
		in, want int
	}{
		{0, defaultDocWidth},
		{-40, defaultDocWidth},
		{100, minDocWidth},
		{599, minDocWidth},
		{900, 900},
		{5000, maxDocWidth},
	} {
		cfg := Config{DocWidth: c.in}
		normalizeDocWidth(&cfg)
		if cfg.DocWidth != c.want {
			t.Fatalf("normalizeDocWidth(%d) = %d, want %d", c.in, cfg.DocWidth, c.want)
		}
	}
	if got := defaultConfig().DocWidth; got != defaultDocWidth {
		t.Fatalf("default width = %d, want %d", got, defaultDocWidth)
	}
}

func TestNormalizeTheme(t *testing.T) {
	for in, want := range map[string]string{
		"":                    ThemeAuto,
		" auto ":              ThemeAuto,
		"xuanmo":              ThemeXuanmo,
		"xuanmo-dimmed":       ThemeXuanmoDimmed,
		"xuanzhi":             ThemeXuanzhi,
		"xuanzhi-dimmed":      ThemeXuanzhiDimmed,
		"canghai":             ThemeCanghai,
		"qingci":              ThemeQingci,
		"dracula":             ThemeAuto,
		"<script>alert(1)</>": ThemeAuto,
	} {
		if got := normalizeTheme(in); got != want {
			t.Fatalf("normalizeTheme(%q) = %q, want %q", in, got, want)
		}
	}
	if got := defaultConfig().Theme; got != ThemeAuto {
		t.Fatalf("default theme = %q, want %q", got, ThemeAuto)
	}
}

func TestNormalizeCodeTheme(t *testing.T) {
	for in, want := range map[string]string{
		"":           CodeThemeSoft,
		" soft ":     CodeThemeSoft,
		"okaidia":    CodeThemeOkaidia,
		"  github  ": CodeThemeGitHub,
		"monokai":    CodeThemeSoft,
		"<script>":   CodeThemeSoft,
	} {
		if got := normalizeCodeTheme(in); got != want {
			t.Fatalf("normalizeCodeTheme(%q) = %q, want %q", in, got, want)
		}
	}
	if got := defaultConfig().CodeTheme; got != CodeThemeSoft {
		t.Fatalf("default theme = %q, want %q", got, CodeThemeSoft)
	}
}

func TestNormalizeMarkStyle(t *testing.T) {
	for in, want := range map[string]string{
		"":            MarkStyleBlock,
		" block ":     MarkStyleBlock,
		"underline":   MarkStyleUnderline,
		" UnderLine ": MarkStyleBlock,
		"highlight":   MarkStyleBlock,
		"<script>":    MarkStyleBlock,
	} {
		if got := normalizeMarkStyle(in); got != want {
			t.Fatalf("normalizeMarkStyle(%q) = %q, want %q", in, got, want)
		}
	}
	if got := defaultConfig().MarkStyle; got != MarkStyleBlock {
		t.Fatalf("default mark style = %q, want %q", got, MarkStyleBlock)
	}
}

func TestNormalizeMarkColor(t *testing.T) {
	for in, want := range map[string]string{
		"":         "",
		"  ":       "",
		"#8b7cf8":  "#8b7cf8",
		" #ABC ":   "#abc",
		"#FFCC00":  "#ffcc00",
		"8b7cf8":   "",
		"#12345":   "",
		"#1234567": "",
		"red":      "",
		"#gggggg":  "",
		"<script>": "",
	} {
		if got := normalizeMarkColor(in); got != want {
			t.Fatalf("normalizeMarkColor(%q) = %q, want %q", in, got, want)
		}
	}
	if got := defaultConfig().MarkColor; got != "" {
		t.Fatalf("default mark color = %q, want empty", got)
	}
}

func TestNormalizeProtocol(t *testing.T) {
	for in, want := range map[string]string{
		"":          ProtocolAnthropic,
		"  ":        ProtocolAnthropic,
		"anthropic": ProtocolAnthropic,
		" grok ":    ProtocolGrok,
		"Anthropic": ProtocolAnthropic,
		"chatgpt":   ProtocolAnthropic,
		"<script>":  ProtocolAnthropic,
	} {
		if got := normalizeProtocol(in); got != want {
			t.Fatalf("normalizeProtocol(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestNormalizeModelProxy(t *testing.T) {
	// Anything but "off" keeps the model's requests on the proxy, so a
	// missing or hand-broken setting cannot cut them off.
	for in, want := range map[string]string{
		"":         ModelProxyOn,
		"  ":       ModelProxyOn,
		"on":       ModelProxyOn,
		" off ":    ModelProxyOff,
		"off":      ModelProxyOff,
		"On":       ModelProxyOn,
		"direct":   ModelProxyOn,
		"<script>": ModelProxyOn,
	} {
		if got := normalizeModelProxy(in); got != want {
			t.Fatalf("normalizeModelProxy(%q) = %q, want %q", in, got, want)
		}
	}
	if got := defaultConfig().ModelProxy; got != ModelProxyOn {
		t.Fatalf("default model proxy = %q, want %q", got, ModelProxyOn)
	}
}

func TestNormalizeTabOrder(t *testing.T) {
	for in, want := range map[string]string{
		"":       TabOrderTime,
		"time":   TabOrderTime,
		" type ": TabOrderType,
		"type":   TabOrderType,
		"Tabs":   TabOrderTime,
	} {
		if got := normalizeTabOrder(in); got != want {
			t.Fatalf("normalizeTabOrder(%q) = %q, want %q", in, got, want)
		}
	}
	if got := defaultConfig().TabOrder; got != TabOrderTime {
		t.Fatalf("default tab order = %q, want %q", got, TabOrderTime)
	}
}

func TestNormalizeEngine(t *testing.T) {
	for in, want := range map[string]string{
		"":         EngineProvider,
		"provider": EngineProvider,
		"agentcli": EngineAgentCLI,
		"unknown":  EngineProvider,
	} {
		if got := normalizeEngine(in); got != want {
			t.Fatalf("normalizeEngine(%q) = %q, want %q", in, got, want)
		}
	}
}
