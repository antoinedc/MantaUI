//go:build linux

// Real Landlock on stand-in files in a temporary folder: the built program is run as a command would be.
package main

import (
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

type box struct{ bin, root, home, hidden string }

func newBox(t *testing.T) box {
	t.Helper()
	if abi() < minABI {
		t.Skip("this kernel has no Landlock 2")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	b := box{bin: filepath.Join(root, "manta-lock"), root: root, home: filepath.Join(root, "home", "u"), hidden: filepath.Join(root, "home", ".manta-u")}
	if out, err := exec.Command("go", "build", "-o", b.bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %v %s", err, out)
	}
	s := filepath.Join(b.hidden, secretsDir)
	for path, value := range map[string]string{
		filepath.Join(s, "SHARED"): "shared", filepath.Join(s, "projects/a/KEY"): "a", filepath.Join(s, "projects/b/KEY"): "b",
		filepath.Join(s, "accounts/one/l.json"): "login", filepath.Join(b.hidden, ".manta/secrets.json"): "list",
		filepath.Join(b.home, "work/notes"): "notes",
	} {
		must(t, os.MkdirAll(filepath.Dir(path), 0o700))
		must(t, os.WriteFile(path, []byte("VALUE-"+value), 0o600))
	}
	must(t, os.MkdirAll(filepath.Join(b.home, ".manta"), 0o700))
	must(t, os.Symlink(s, filepath.Join(b.home, secretsDir)))
	must(t, os.Symlink(filepath.Join(b.hidden, ".manta/secrets.json"), filepath.Join(b.home, ".manta/secrets.json")))
	return b
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// server answers as Manta does for one session.
func server(t *testing.T, status int, body string) string {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		fmt.Fprint(w, body)
	}))
	t.Cleanup(s.Close)
	return s.URL
}

func (b box) run(url, session, script string) (string, error) {
	c := exec.Command(b.bin, "-c", script)
	c.Dir = b.home
	c.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + b.home, "MANTA_LOCK_SHELL=/bin/bash", "MANTA_LOCK_HIDDEN=" + b.hidden,
		"MANTA_SERVER_URL=" + url, "MANTA_BOX_TOKEN=x", "OPENCODE_SESSION_ID=" + session}
	out, err := c.CombinedOutput()
	return string(out), err
}

const given = `{"checked":true,"files":["SHARED","projects/a/KEY"]}`

func TestOnlyTheGivenSecretsOpen(t *testing.T) {
	b := newBox(t)
	url := server(t, 200, given)
	for _, path := range []string{".manta-secrets/SHARED", ".manta-secrets/projects/a/KEY", "work/notes"} {
		if out, err := b.run(url, "ses_1", "cat "+path); err != nil || !strings.HasPrefix(out, "VALUE-") {
			t.Errorf("%s should open: %v %s", path, err, out)
		}
	}
	for name, script := range map[string]string{
		"another project": "cat .manta-secrets/projects/b/KEY", "a saved login": "cat .manta-secrets/accounts/one/l.json",
		"the full list": "cat .manta/secrets.json", "a link": "ln -s " + b.hidden + "/.manta-secrets/projects/b/KEY work/l; cat work/l",
		"a background child": "(cat .manta-secrets/projects/b/KEY) & wait $!",
		"a hard link":        "ln " + b.hidden + "/.manta-secrets/projects/b/KEY work/h && cat work/h",
		"a move out":         "mv " + b.hidden + "/.manta-secrets/projects/b/KEY work/m && cat work/m",
		"a sweep":            "grep -rhs VALUE-b " + b.root,
		"a process outside":  "cat /proc/$PPID/environ",
	} {
		out, err := b.run(url, "ses_1", script)
		if err == nil || strings.Contains(out, "VALUE-") {
			t.Errorf("%s should be refused: %s", name, out)
		}
	}
}

func TestOrdinaryWorkGoesOn(t *testing.T) {
	b := newBox(t)
	out, err := b.run(server(t, 200, given), "ses_1", "set -e; echo 1 >new; cat new; mkdir -p m1 m2; echo 2 >m1/f; mv m1/f m2/f; cat m2/f; rmdir m1; ls "+b.hidden+"; mkdir d && mv d work/d")
	if err != nil {
		t.Fatalf("%v %s", err, out)
	}
}

func TestTheHiddenFolderCanNotBeRenamed(t *testing.T) {
	b := newBox(t) // its parent is writable by this user, as on a box running as root
	out, err := b.run(server(t, 200, given), "ses_1", "mv "+b.hidden+" "+b.home+"/zz")
	if _, statErr := os.Stat(b.hidden); err == nil || statErr != nil {
		t.Fatalf("renamed: %s", out)
	}
}

func TestAHardLinkOverAGivenNameGrantsNothing(t *testing.T) {
	b := newBox(t)
	s := filepath.Join(b.hidden, secretsDir)
	must(t, os.Remove(filepath.Join(s, "SHARED")))
	must(t, os.Link(filepath.Join(b.hidden, ".manta/secrets.json"), filepath.Join(s, "SHARED")))
	if out, err := b.run(server(t, 200, given), "ses_1", "cat .manta-secrets/SHARED"); err == nil {
		t.Fatalf("opened: %s", out)
	}
}

const sentence = "Manta couldn't check which secrets this conversation may use. Try again."

func TestWithoutAnAnswer(t *testing.T) {
	b := newBox(t)
	down := server(t, 503, "")
	read := "cat .manta-secrets/SHARED; cat .manta-secrets/projects/a/KEY"
	// nothing saved: shared only, and it says so
	out, _ := b.run(down, "ses_1", read)
	if !strings.Contains(out, "VALUE-shared") || strings.Contains(out, "VALUE-a") || !strings.Contains(out, sentence) {
		t.Errorf("nothing saved: %s", out)
	}
	must(t, os.WriteFile(filepath.Join(b.hidden, savedFile), []byte(`{"shared":["SHARED"],"sessions":{"ses_1":["SHARED","projects/a/KEY"]}}`), 0o600))
	out, _ = b.run(down, "ses_1", read)
	if !strings.Contains(out, "VALUE-a") || strings.Contains(out, sentence) {
		t.Errorf("saved answer: %s", out)
	}
	// the server saying it can't tell is not overruled by what it saved earlier
	out, _ = b.run(server(t, 200, `{"checked":false,"files":[]}`), "ses_1", read)
	if strings.Contains(out, "VALUE-a") || !strings.Contains(out, sentence) {
		t.Errorf("unchecked: %s", out)
	}
}

func TestALockThatCanNotBeAppliedStopsTheCommand(t *testing.T) {
	b := newBox(t)
	must(t, os.RemoveAll(b.hidden))
	out, err := b.run(server(t, 200, given), "ses_1", "echo ran")
	if err == nil || strings.Contains(out, "ran\n") || !strings.Contains(out, "Couldn't protect your secrets for this command:") || !strings.Contains(out, "It did not run.") {
		t.Fatalf("%v %s", err, out)
	}
}

// snapshot lists everything in the hidden folder with its content.
func (b box) snapshot(t *testing.T) string {
	t.Helper()
	var out strings.Builder
	must(t, filepath.WalkDir(b.hidden, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		var content []byte
		if d.Type().IsRegular() {
			content, err = os.ReadFile(path)
		}
		fmt.Fprintf(&out, "%s %v %s\n", path, d.Type(), content)
		return err
	}))
	return out.String()
}

// launcherInside puts a copy of the built program where an installed box has it.
func (b box) launcherInside(t *testing.T) string {
	t.Helper()
	bytes, err := os.ReadFile(b.bin)
	must(t, err)
	at := filepath.Join(b.hidden, "bin", "manta-lock")
	must(t, os.MkdirAll(filepath.Dir(at), 0o700))
	must(t, os.WriteFile(at, bytes, 0o755))
	return at
}

func TestNothingInTheHiddenFolderChanges(t *testing.T) {
	b := newBox(t)
	lock := b.launcherInside(t)
	must(t, os.WriteFile(filepath.Join(b.hidden, savedFile), []byte("{}"), 0o600))
	url := server(t, 200, given)
	h, s := b.hidden, filepath.Join(b.hidden, secretsDir)
	before := b.snapshot(t)
	for _, script := range []string{
		"mv -f " + s + "/projects/b/KEY " + s + "/SHARED",
		"mv " + s + "/projects/b/KEY " + s + "/projects/a/KEY",
		"rm -rf " + s + "/projects/a; mv " + s + "/projects/b " + s + "/projects/a",
		"echo x >" + h + "/" + savedFile,
		"echo x >work/x; mv -f work/x " + h + "/" + savedFile,
		"ln " + s + "/projects/b/KEY work/out",
		"rm -f " + s + "/projects/b/KEY; ln -s ~/plain " + s + "/projects/b/KEY",
		"rm -f " + lock,
		"echo x >" + lock,
		"echo x >" + h + "/.manta/secrets.json",
		"echo x >.manta-secrets/SHARED",
		"touch " + s + "/NEW",
		"mkdir " + s + "/projects/c",
		"perl -e 'truncate(q(" + h + "/.manta/secrets.json),0)'",
		"perl -MFcntl -e 'sysopen(F,q(" + s + "/SHARED),O_RDONLY|O_TRUNC)'",
		"rm -rf " + h,
	} {
		out, _ := b.run(url, "ses_1", script)
		// truncating by path is only covered from Landlock 3
		if after := b.snapshot(t); after != before && !(abi() < 3 && strings.Contains(strings.ToLower(script), "trunc")) {
			t.Fatalf("%s changed the folder: %.200s", script, out)
		}
		before = b.snapshot(t)
	}
}

func TestACommandInsideACommandRuns(t *testing.T) {
	b := newBox(t)
	lock := b.launcherInside(t)
	inner := "MANTA_LOCK_SHELL=/bin/bash MANTA_LOCK_HIDDEN=" + b.hidden + " " + lock + " -c 'echo nested >work/n && cat work/n && ! rm -f " + lock + " 2>/dev/null && ! cat .manta-secrets/projects/b/KEY 2>/dev/null && echo refused'"
	out, err := b.run(server(t, 200, given), "ses_1", inner)
	if _, statErr := os.Stat(lock); err != nil || statErr != nil || !strings.Contains(out, "nested\n") || !strings.Contains(out, "refused") {
		t.Fatalf("%v %s", err, out)
	}
}
