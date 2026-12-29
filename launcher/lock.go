//go:build linux

// Landlock can only allow, not exclude: reading and every kind of change are granted on everything beside each folder on the way
// to the hidden one, and inside it only the reading of the named files and of this program. So a command changes nothing in the
// hidden folder, nor renames it (which matters where the user can write its parent: a box running as root).
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/landlock-lsm/go-landlock/landlock"
	ll "github.com/landlock-lsm/go-landlock/landlock/syscall"
)

// for a box whose user can't list "/"
var top = strings.Fields("bin boot data dev etc home lib lib32 lib64 media mnt nix opt proc root run sbin snap srv sys tmp usr var volumes workspace")

// grantable returns the path of a named secret file, or "" when it must not be granted: outside the secrets folder, reached
// through a link, not a regular file, or with a second name (a hard link to Manta's full list, say).
func grantable(hidden, name string) string {
	if !filepath.IsLocal(name) {
		return ""
	}
	path := filepath.Join(hidden, secretsDir, name)
	if real, err := filepath.EvalSymlinks(path); err != nil || real != path {
		return ""
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		return ""
	}
	return path
}

// grants lists what may be read: every folder and file that isn't the hidden folder or on the way to it.
func grants(hidden, home string) (dirs, files []string, err error) {
	onTheWay := map[string]bool{}
	for d := filepath.Dir(hidden); ; d = filepath.Dir(d) {
		onTheWay[d] = true
		if d == filepath.Dir(d) {
			break
		}
	}
	add := func(path string, mode os.FileMode) {
		switch {
		case mode.IsDir():
			dirs = append(dirs, path)
		case mode.IsRegular():
			files = append(files, path)
		}
	}
	var walk func(string) error
	walk = func(d string) error {
		entries, err := os.ReadDir(d)
		if err != nil {
			// folders that can't be listed: the known names at the top, and the home where its parent is closed
			var known []string
			switch {
			case d == "/":
				for _, n := range top {
					known = append(known, "/"+n)
				}
			case d == filepath.Dir(home):
				known = []string{home}
			default:
				return err
			}
			for _, p := range known {
				info, err := os.Lstat(p)
				if err != nil {
					continue
				}
				if onTheWay[p] {
					if err := walk(p); err != nil {
						return err
					}
				} else {
					add(p, info.Mode())
				}
			}
			return nil
		}
		for _, e := range entries {
			p := filepath.Join(d, e.Name())
			switch {
			case p == hidden || e.Type()&os.ModeSymlink != 0: // a link is judged by where it lands
			case onTheWay[p]:
				if err := walk(p); err != nil {
					return err
				}
			default:
				add(p, e.Type())
			}
		}
		return nil
	}
	err = walk("/")
	return dirs, files, err
}

func lock(hidden, home string, allowed []string) error {
	real, err := filepath.EvalSymlinks(hidden)
	if err != nil {
		return fmt.Errorf("the folder of secrets can't be found: %w", err)
	}
	hidden = real
	if real, err := filepath.EvalSymlinks(home); err == nil {
		home = real
	}
	dirs, files, err := grants(hidden, home)
	if err != nil {
		return err
	}
	var given []string
	for _, name := range allowed {
		if p := grantable(hidden, name); p != "" {
			given = append(given, p)
		}
	}
	read, write := landlock.AccessFSSet(ll.AccessFSReadFile), landlock.AccessFSSet(ll.AccessFSWriteFile)
	// emptying a file by its path is only covered from Landlock 3 (Linux 6.2)
	if abi() >= 3 {
		write |= landlock.AccessFSSet(ll.AccessFSTruncate)
	}
	// everything that changes what a folder holds, moves between folders included
	change := landlock.AccessFSSet(ll.AccessFSRemoveDir | ll.AccessFSRemoveFile | ll.AccessFSMakeChar | ll.AccessFSMakeDir | ll.AccessFSMakeReg |
		ll.AccessFSMakeSock | ll.AccessFSMakeFifo | ll.AccessFSMakeBlock | ll.AccessFSMakeSym | ll.AccessFSRefer)
	return landlock.MustConfig(read|write|change).RestrictPaths(
		landlock.PathAccess(read|write|change, dirs...).IgnoreIfMissing(),
		landlock.PathAccess(read|write, files...).IgnoreIfMissing(),
		landlock.PathAccess(read, given...).IgnoreIfMissing(),
		// this program, so that a command started inside a command can start it again
		landlock.PathAccess(read, filepath.Join(hidden, binDir)).IgnoreIfMissing(),
	)
}
