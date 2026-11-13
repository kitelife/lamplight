package app

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"

	"golang.org/x/image/font/sfnt"
)

// Fonts lists the font families installed on the system, so the reading
// assistant's font pickers offer what the machine can actually render.
type Fonts struct {
	once     sync.Once
	families []string
	err      error
}

func newFonts() *Fonts { return &Fonts{} }

// List returns the installed font families, sorted for display. The walk
// runs once; later calls reuse the result.
func (f *Fonts) List() ([]string, error) {
	f.once.Do(func() { f.families, f.err = systemFontFamilies() })
	if f.err != nil {
		return nil, f.err
	}
	out := make([]string, len(f.families))
	copy(out, f.families)
	return out, nil
}

// fontDirs returns the usual font locations of the platform, most system
// fonts included. Missing directories are simply skipped.
func fontDirs() []string {
	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "darwin":
		dirs := []string{
			"/System/Library/Fonts",
			"/System/Library/Fonts/Supplemental",
			"/Library/Fonts",
			"/Network/Library/Fonts",
		}
		if home != "" {
			dirs = append(dirs, filepath.Join(home, "Library/Fonts"))
		}
		return dirs
	case "windows":
		dirs := []string{}
		if root := os.Getenv("SystemRoot"); root != "" {
			dirs = append(dirs, filepath.Join(root, "Fonts"))
		}
		if local := os.Getenv("LOCALAPPDATA"); local != "" {
			dirs = append(dirs, filepath.Join(local, "Microsoft", "Windows", "Fonts"))
		}
		return dirs
	default:
		dirs := []string{"/usr/share/fonts", "/usr/local/share/fonts"}
		if home != "" {
			dirs = append(dirs, filepath.Join(home, ".local", "share", "fonts"), filepath.Join(home, ".fonts"))
		}
		return dirs
	}
}

// fontCollectionExts are the SFNT containers the parser understands.
func isFontFile(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".ttf", ".otf", ".ttc", ".otc", ".dfont":
		return true
	}
	return false
}

// systemFontFamilies asks the platform's font engine first: on macOS
// CoreText also knows fonts registered from asset bundles or user folders
// that a directory walk would miss. Other platforms fall back to reading
// the font files themselves.
func systemFontFamilies() ([]string, error) {
	if families := platformFontFamilies(); len(families) > 0 {
		return cleanFamilies(families), nil
	}
	return scanFontFamilies()
}

// scanFontFamilies walks the platform font directories and parses the
// family names out of every font. A file that cannot be read is skipped: a
// single protected or broken face must not hide the rest of the list.
func scanFontFamilies() ([]string, error) {
	var families []string
	visited := 0
	for _, root := range fontDirs() {
		info, err := os.Stat(root)
		if err != nil || !info.IsDir() {
			continue
		}
		_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil || entry.IsDir() || !isFontFile(entry.Name()) {
				return nil
			}
			visited++
			families = append(families, fontFamilies(path)...)
			return nil
		})
	}
	if len(families) == 0 {
		if visited == 0 {
			return nil, errors.New("没有找到系统字体目录")
		}
		return nil, errors.New("无法读取系统字体列表")
	}
	return cleanFamilies(families), nil
}

// cleanFamilies trims, deduplicates and sorts family names. The system's
// private faces (names starting with ".") are not something a reader can
// choose, so they are left out.
func cleanFamilies(names []string) []string {
	seen := make(map[string]string)
	for _, raw := range names {
		name := strings.TrimSpace(raw)
		if name == "" || strings.HasPrefix(name, ".") {
			continue
		}
		key := strings.ToLower(name)
		if _, ok := seen[key]; !ok {
			seen[key] = name
		}
	}
	families := make([]string, 0, len(seen))
	for _, name := range seen {
		families = append(families, name)
	}
	sort.Slice(families, func(i, j int) bool {
		return strings.ToLower(families[i]) < strings.ToLower(families[j])
	})
	return families
}

// fontFamilies reads the family names of every face in one font file. The
// typographic family is preferred, so weights of one family collapse into a
// single entry; the basic family is the fallback for older fonts.
func fontFamilies(path string) []string {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	collection, err := sfnt.ParseCollectionReaderAt(f)
	if err != nil {
		return nil
	}
	var families []string
	var buf sfnt.Buffer
	for i, n := 0, collection.NumFonts(); i < n; i++ {
		font, err := collection.Font(i)
		if err != nil {
			continue
		}
		if name := familyName(font, &buf); name != "" {
			families = append(families, name)
		}
	}
	return families
}

// familyName prefers the typographic family so the weights of one family
// collapse into a single entry. Names starting with "." are the system's
// private UI faces, not something a reader can choose.
func familyName(font *sfnt.Font, buf *sfnt.Buffer) string {
	for _, id := range []sfnt.NameID{sfnt.NameIDTypographicFamily, sfnt.NameIDFamily} {
		name, err := font.Name(buf, id)
		if err != nil {
			continue
		}
		name = strings.TrimSpace(name)
		if name != "" && !strings.HasPrefix(name, ".") {
			return name
		}
	}
	return ""
}
