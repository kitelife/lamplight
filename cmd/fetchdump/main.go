//go:build !js

// Fetches a page with the app's Docs.Fetch (netproxy + charset) and writes
// the HTML to a file, for sanitizer testing outside the app.
package main

import (
	"context"
	"fmt"
	"os"
	"time"

	"lamplight/internal/app"
)

func main() {
	if len(os.Args) < 3 {
		fmt.Println("usage: fetchdump <url> <out>")
		os.Exit(2)
	}
	docs, _, _, _, _ := app.New()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	doc, err := docs.Fetch(ctx, os.Args[1])
	if err != nil {
		fmt.Println("fetch error:", err)
		os.Exit(1)
	}
	if err := os.WriteFile(os.Args[2], []byte(doc.HTML), 0o644); err != nil {
		fmt.Println("write error:", err)
		os.Exit(1)
	}
	fmt.Printf("fetched %d bytes, final url %s, title %s\n", len(doc.HTML), doc.URL, doc.Title)
}
