//go:build linux

// manta-lock: the program an agent's command starts in place of the shell (the manta plugin swaps it in). It asks Manta which
// secret files the command's conversation is given, refuses the reading of every other file in the hidden folder and every change
// inside it (Landlock), and becomes the real shell. Listing and the network are not limited.
//
//	manta-lock --abi        prints the kernel's Landlock version (0: none)
//	manta-lock <args...>    MANTA_LOCK_SHELL (the real shell) MANTA_LOCK_HIDDEN (the folder beside the home)
package main

import (
	"fmt"
	"os"
	"syscall"

	ll "github.com/landlock-lsm/go-landlock/landlock/syscall"
)

// Version 2 of Landlock (kernel 5.19) is the first that lets a file move between folders at all.
const minABI = 2

func abi() int {
	v, err := ll.LandlockGetABIVersion()
	if err != nil || v < 0 {
		return 0
	}
	return v
}

func fail(reason any) {
	fmt.Fprintf(os.Stderr, "Couldn't protect your secrets for this command: %v. It did not run.\n", reason)
	os.Exit(126)
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--abi" {
		fmt.Println(abi())
		return
	}
	shell, hidden := os.Getenv("MANTA_LOCK_SHELL"), os.Getenv("MANTA_LOCK_HIDDEN")
	os.Unsetenv("MANTA_LOCK_SHELL")
	os.Unsetenv("MANTA_LOCK_HIDDEN")
	if shell == "" || hidden == "" {
		fail("the lock was started without its shell or folder")
	}
	if abi() >= minABI {
		home, err := os.UserHomeDir()
		if err != nil {
			fail(err)
		}
		allowed := allowedFiles(hidden, os.Getenv("OPENCODE_SESSION_ID"))
		if err := lock(hidden, home, allowed.files); err != nil {
			fail(err)
		}
		if allowed.unchecked {
			fmt.Fprintln(os.Stderr, "Manta couldn't check which secrets this conversation may use. Try again.")
		}
	}
	fail(syscall.Exec(shell, append([]string{shell}, os.Args[1:]...), os.Environ()))
}
