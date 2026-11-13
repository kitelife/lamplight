package app

import "testing"

func TestNormalizeResultType(t *testing.T) {
	cfg := Config{ResultFont: " Georgia ", ResultFontFallback: " PingFang SC "}
	normalizeResultType(&cfg)
	if cfg.ResultFont != "Georgia" || cfg.ResultFontFallback != "PingFang SC" {
		t.Fatalf("font names were not trimmed: %+v", cfg)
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
