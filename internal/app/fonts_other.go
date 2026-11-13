//go:build !(darwin && (amd64 || arm64))

package app

// platformFontFamilies has no native font engine to ask on this platform;
// the directory scan in fonts.go covers it.
func platformFontFamilies() []string { return nil }
