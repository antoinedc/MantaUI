//go:build linux

// Which secret files this conversation is given: asked of Manta's server; without an answer, what it last saved in the hidden
// folder; without that, the shared ones. A conversation with nothing saved is asked about for longer. All paths are relative to
// the secrets folder.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

const (
	secretsDir = ".manta-secrets"
	savedFile  = "secret-access.json" // src/server/secretFilesRoute.mjs writes it
	binDir     = "bin"                // where this program is installed (src/server/secretsMove.mjs)
)

const (
	answerWait      = 2 * time.Second  // with a saved answer to fall back on
	firstAnswerWait = 10 * time.Second // without one: all the tries together
	askPause        = 250 * time.Millisecond
)

// a refusal is an answer: asking again wouldn't change it
var errRefused = errors.New("refused")

type answer struct {
	files     []string
	unchecked bool // shared secrets only, because nothing could say more
}

// sharedInFolder: the regular files directly in the secrets folder are the shared secrets (the others are in subfolders).
func sharedInFolder(hidden string) []string {
	entries, err := os.ReadDir(filepath.Join(hidden, secretsDir))
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if e.Type().IsRegular() {
			out = append(out, e.Name())
		}
	}
	return out
}

func boxToken(hidden string) string {
	if t := os.Getenv("MANTA_BOX_TOKEN"); t != "" {
		return t
	}
	raw, err := os.ReadFile(filepath.Join(hidden, ".manta", "auth.json"))
	if err != nil {
		return ""
	}
	var a struct {
		Token string `json:"box_token"`
	}
	if json.Unmarshal(raw, &a) != nil {
		return ""
	}
	return a.Token
}

type reply struct {
	Checked bool     `json:"checked"`
	Files   []string `json:"files"`
}

func ask(ctx context.Context, hidden, sessionID string) (*reply, error) {
	base := os.Getenv("MANTA_SERVER_URL")
	if base == "" {
		base = "http://127.0.0.1:8787"
	}
	body, _ := json.Marshal(map[string]string{"sessionID": sessionID})
	req, err := http.NewRequestWithContext(ctx, "POST", base+"/api/agent/secret-files", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("authorization", "Bearer "+boxToken(hidden))
	// no proxy: the token only ever goes to the box's own server
	client := &http.Client{Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true}}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode >= 400 && res.StatusCode < 500 {
		return nil, fmt.Errorf("%w: %s", errRefused, res.Status)
	}
	if res.StatusCode != http.StatusOK {
		return nil, errors.New(res.Status)
	}
	var r reply
	if err := json.NewDecoder(res.Body).Decode(&r); err != nil {
		return nil, err
	}
	return &r, nil
}

// askFor asks once within `wait`, or with `again` until there is a real answer or `wait` is over.
func askFor(hidden, sessionID string, wait time.Duration, again bool) (*reply, error) {
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	for {
		r, err := ask(ctx, hidden, sessionID)
		if !again || (err == nil && r.Checked) || errors.Is(err, errRefused) {
			return r, err
		}
		select {
		case <-ctx.Done():
			return r, err
		case <-time.After(askPause):
		}
	}
}

type savedAnswers struct {
	Shared   []string            `json:"shared"`
	Sessions map[string][]string `json:"sessions"`
}

func readSaved(hidden string) (saved savedAnswers, ok bool) {
	raw, err := os.ReadFile(filepath.Join(hidden, savedFile))
	return saved, err == nil && json.Unmarshal(raw, &saved) == nil
}

func allowedFiles(hidden, sessionID string) answer {
	before, _ := readSaved(hidden)
	wait, again := answerWait, false
	if _, known := before.Sessions[sessionID]; !known && sessionID != "" {
		wait, again = firstAnswerWait, true
	}
	r, err := askFor(hidden, sessionID, wait, again)
	if err == nil && r.Checked {
		return answer{files: r.Files}
	}
	// read again: the server may have saved an answer while this one waited
	saved, ok := readSaved(hidden)
	// an answer that says "couldn't check" is not overruled by an older one
	if err != nil && ok {
		if files, known := saved.Sessions[sessionID]; known {
			return answer{files: files}
		}
	}
	shared := saved.Shared
	if !ok {
		shared = sharedInFolder(hidden)
	}
	// a command of no conversation has nothing to check: shared is all it was ever going to get
	return answer{files: shared, unchecked: sessionID != ""}
}
