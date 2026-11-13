package app

import "testing"

func TestShellOpenExternalRejectsNonWebLinks(t *testing.T) {
	shell := NewShell()
	for _, link := range []string{
		"",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"ftp://example.com/file",
		"https://",
	} {
		if err := shell.OpenExternal(link); err == nil {
			t.Fatalf("OpenExternal(%q) accepted a non-web link", link)
		}
	}
}
