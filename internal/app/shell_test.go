package app

import "testing"

func TestShellOpenDocumentRejectsUnknownAddresses(t *testing.T) {
	shell := NewShell()
	for _, address := range []string{
		"",
		"lamplight://usage-guide",
		"javascript:alert(1)",
		"ftp://example.com/file",
	} {
		if err := shell.OpenDocument(address); err == nil {
			t.Fatalf("OpenDocument(%q) accepted an address it cannot open", address)
		}
	}
}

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
