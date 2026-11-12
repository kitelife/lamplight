package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"github.com/egoist/mygo"
)

// sessionLimit bounds the stored session. It holds tabs and results, never
// document bodies, so it stays small.
const sessionLimit = 16 << 20

// Session stores the reader's last session — the open documents and their
// results — so the app opens where it left off. The payload is the
// frontend's own JSON: this service only keeps it safe.
type Session struct {
	mu   sync.Mutex
	once sync.Once
	path string
	err  error
}

func newSession() *Session { return &Session{} }

// Load returns the stored session, "" when there is none.
func (s *Session) Load() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return "", err
	}
	data, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// Save stores the session, replacing the previous one. The write goes to a
// temporary file first, so a crash never leaves half a session.
func (s *Session) Save(data string) error {
	if len(data) > sessionLimit {
		return errors.New("会话数据过大")
	}
	if !json.Valid([]byte(data)) {
		return errors.New("会话数据不是合法 JSON")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.init(); err != nil {
		return err
	}
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("写入会话失败: %w", err)
	}
	tmp, err := os.CreateTemp(dir, "session-*.json")
	if err != nil {
		return fmt.Errorf("写入会话失败: %w", err)
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.WriteString(data); err != nil {
		tmp.Close()
		return fmt.Errorf("写入会话失败: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("写入会话失败: %w", err)
	}
	if err := os.Rename(tmp.Name(), s.path); err != nil {
		return fmt.Errorf("写入会话失败: %w", err)
	}
	return nil
}

// init resolves the session file once, on first use, so nothing touches the
// file system before the app is ready.
func (s *Session) init() error {
	s.once.Do(func() {
		dir, err := mygo.App.Path(mygo.PathUserData)
		if err != nil {
			s.err = err
			return
		}
		s.path = filepath.Join(dir, "session.json")
	})
	return s.err
}
