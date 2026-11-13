//go:build darwin && (amd64 || arm64)

package app

import (
	"bytes"
	"strings"
	"sync"

	"github.com/ebitengine/purego"
)

// CoreText knows every family the system can render, including fonts it
// registers from asset bundles or user folders that a directory walk would
// miss. Calling it through purego keeps the font list on the same source
// the WebView uses, without a cgo dependency.

const cfStringEncodingUTF8 = 0x08000100

type coreTextFonts struct {
	release      func(cf uintptr)
	arrayCount   func(array uintptr) int
	arrayAt      func(array uintptr, index int) uintptr
	stringLength func(s uintptr) int
	stringMax    func(length int, encoding uint32) int
	stringGet    func(s uintptr, buf *byte, size int, encoding uint32) bool
	copyFamilies func() uintptr
}

var (
	coreTextOnce sync.Once
	coreText     *coreTextFonts
)

func platformFontFamilies() []string {
	coreTextOnce.Do(func() { coreText = loadCoreText() })
	ct := coreText
	if ct == nil {
		return nil
	}
	array := ct.copyFamilies()
	if array == 0 {
		return nil
	}
	defer ct.release(array)

	count := ct.arrayCount(array)
	if count <= 0 {
		return nil
	}
	families := make([]string, 0, count)
	for i := 0; i < count; i++ {
		value := ct.arrayAt(array, i)
		if value == 0 {
			continue
		}
		size := ct.stringMax(ct.stringLength(value), cfStringEncodingUTF8) + 1
		if size <= 1 || size > 4096 {
			continue
		}
		buf := make([]byte, size)
		if !ct.stringGet(value, &buf[0], size, cfStringEncodingUTF8) {
			continue
		}
		if end := bytes.IndexByte(buf, 0); end >= 0 {
			buf = buf[:end]
		}
		if name := strings.TrimSpace(string(buf)); name != "" {
			families = append(families, name)
		}
	}
	return families
}

func loadCoreText() *coreTextFonts {
	open := func(path string) uintptr {
		handle, err := purego.Dlopen(path, purego.RTLD_LAZY|purego.RTLD_GLOBAL)
		if err != nil {
			return 0
		}
		return handle
	}
	core := open("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
	text := open("/System/Library/Frameworks/CoreText.framework/CoreText")
	if core == 0 || text == 0 {
		return nil
	}
	ct := &coreTextFonts{}
	for _, f := range []struct {
		lib  uintptr
		fn   any
		name string
	}{
		{core, &ct.release, "CFRelease"},
		{core, &ct.arrayCount, "CFArrayGetCount"},
		{core, &ct.arrayAt, "CFArrayGetValueAtIndex"},
		{core, &ct.stringLength, "CFStringGetLength"},
		{core, &ct.stringMax, "CFStringGetMaximumSizeForEncoding"},
		{core, &ct.stringGet, "CFStringGetCString"},
		// The returned array is +1: the caller releases it.
		{text, &ct.copyFamilies, "CTFontManagerCopyAvailableFontFamilyNames"},
	} {
		ptr, err := purego.Dlsym(f.lib, f.name)
		if err != nil || ptr == 0 {
			return nil
		}
		purego.RegisterFunc(f.fn, ptr)
	}
	return ct
}
