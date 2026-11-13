package app

import (
	"io"
	"os"
)

// readFileLimited reads at most limit bytes of a local file.
func readFileLimited(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit))
}

// New returns the services to bind to the frontend.
func New() (docs *Docs, llm *LLM, settings *Settings, session *Session, fonts *Fonts) {
	settings = newSettings()
	return newDocs(settings), newLLM(settings), settings, newSession(), newFonts()
}
