//go:build linux

// How long the server is asked before falling back. Real durations; no Landlock needed.
package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"
)

const checkedReply = `{"checked":true,"files":["SHARED","projects/a/KEY"]}`

var checkedFiles = []string{"SHARED", "projects/a/KEY"}

// askAt runs allowedFiles against url, with `saved` (if any) as the saved answers, and times it.
func askAt(t *testing.T, url, session, saved string) (answer, time.Duration) {
	t.Helper()
	hidden := t.TempDir()
	if saved != "" {
		must(t, os.WriteFile(filepath.Join(hidden, savedFile), []byte(saved), 0o600))
	}
	t.Setenv("MANTA_SERVER_URL", url)
	t.Setenv("MANTA_BOX_TOKEN", "x")
	start := time.Now()
	got := allowedFiles(hidden, session)
	return got, time.Since(start)
}

// replying answers the nth request (from 1) with what `reply` says, and counts them.
func replying(t *testing.T, reply func(n int32) (time.Duration, int, string)) (string, *atomic.Int32) {
	var asked atomic.Int32
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body) // only then does the server notice a caller that gave up
		wait, status, body := reply(asked.Add(1))
		select {
		case <-time.After(wait):
		case <-r.Context().Done():
			return
		}
		w.WriteHeader(status)
		fmt.Fprint(w, body)
	}))
	t.Cleanup(s.Close)
	return s.URL, &asked
}

func TestAFirstAnswerThatIsSlowIsUsed(t *testing.T) {
	url, _ := replying(t, func(int32) (time.Duration, int, string) { return 4 * time.Second, 200, checkedReply })
	got, _ := askAt(t, url, "ses_1", "")
	if got.unchecked || !slices.Equal(got.files, checkedFiles) {
		t.Fatalf("%+v", got)
	}
}

func TestAServerThatComesUpIsAskedAgain(t *testing.T) {
	free, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	at := free.Addr().String()
	must(t, free.Close()) // refused until the server below listens
	s := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, checkedReply) })}
	t.Cleanup(func() { s.Close() })
	go func() {
		time.Sleep(1500 * time.Millisecond)
		l, err := net.Listen("tcp", at)
		if err != nil {
			t.Error(err)
			return
		}
		s.Serve(l)
	}()
	got, _ := askAt(t, "http://"+at, "ses_1", "")
	if got.unchecked || !slices.Equal(got.files, checkedFiles) {
		t.Fatalf("%+v", got)
	}
}

func TestCouldNotCheckIsAskedAgain(t *testing.T) {
	url, _ := replying(t, func(n int32) (time.Duration, int, string) {
		switch n {
		case 1:
			return 0, 200, `{"checked":false,"files":[]}`
		case 2:
			return 0, 500, ""
		}
		return 0, 200, checkedReply
	})
	got, _ := askAt(t, url, "ses_1", "")
	if got.unchecked || !slices.Equal(got.files, checkedFiles) {
		t.Fatalf("%+v", got)
	}
}

func TestWithoutAnyAnswerItFallsBackAfterTenSeconds(t *testing.T) {
	url, _ := replying(t, func(int32) (time.Duration, int, string) { return time.Minute, 200, checkedReply })
	got, took := askAt(t, url, "ses_1", "")
	if !got.unchecked || len(got.files) != 0 || took < 9*time.Second || took > 11*time.Second {
		t.Fatalf("%+v after %v", got, took)
	}
}

func TestARefusalIsNotAskedAgain(t *testing.T) {
	url, asked := replying(t, func(int32) (time.Duration, int, string) { return 0, 401, "" })
	got, took := askAt(t, url, "ses_1", "")
	if !got.unchecked || asked.Load() != 1 || took > time.Second {
		t.Fatalf("%+v, asked %d times in %v", got, asked.Load(), took)
	}
}

func TestASavedAnswerKeepsTheShortLimit(t *testing.T) {
	url, asked := replying(t, func(int32) (time.Duration, int, string) { return time.Minute, 200, checkedReply })
	got, took := askAt(t, url, "ses_1", `{"shared":["SHARED"],"sessions":{"ses_1":["SHARED","projects/a/KEY"]}}`)
	if got.unchecked || !slices.Equal(got.files, checkedFiles) || asked.Load() != 1 || took > 3*time.Second {
		t.Fatalf("%+v, asked %d times in %v", got, asked.Load(), took)
	}
}

// there is nothing to check for it: shared is all it gets
func TestACommandOfNoConversationIsNotHeld(t *testing.T) {
	url, asked := replying(t, func(int32) (time.Duration, int, string) { return 0, 503, "" })
	_, took := askAt(t, url, "", "")
	if asked.Load() != 1 || took > time.Second {
		t.Fatalf("asked %d times in %v", asked.Load(), took)
	}
}
