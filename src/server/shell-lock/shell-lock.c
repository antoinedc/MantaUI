// shell-lock: the per-command WRITE lock of a project chat's shell (fix design 2026-12-22, brief 4). The manta plugin puts this binary in
// place of the shell opencode spawns, so `shell-lock -c <command>` restricts itself with the kernel's Landlock and then becomes the real
// shell. Reads, running programs, the network and sockets are untouched; writes are allowed everywhere EXCEPT the protected folders.
//
// This is also the launcher the agent command isolation spec (#73) applies per command: its rules are added HERE, not in a second binary.
//
// Environment (set by the plugin): MANTA_LOCK_DIR, the folder of one policy file per session; MANTA_LOCK_SHELL, the real shell;
// OPENCODE_SESSION_ID, set by opencode. The policy (written by src/server/projectLock.mjs), one mark per line:
//     protect /abs/folder     no write below it
//     own /abs/folder         writable, also inside a protected one
//     removable /abs/folder   empty folders below it may be removed (a worktree beside the repository)
// Folders are real paths. No session or no policy file: the command runs unrestricted. A lock that can't be applied NEVER stops a command:
// it runs unrestricted and says so on stderr (silently where this kernel simply has no usable Landlock).
//
// Landlock has no "deny", so every entry beside a protected folder and beside its parents is granted one by one. Hence the one cost: nothing
// new can be created directly in a parent of a protected folder.

#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

// the kernel ABI (linux/landlock.h), declared here so old build headers don't matter
#define SYS_CREATE_RULESET 444
#define SYS_ADD_RULE 445
#define SYS_RESTRICT_SELF 446
#define A_WRITE_FILE (1ULL << 1)
#define A_REMOVE_DIR (1ULL << 4)
#define A_REMOVE_FILE (1ULL << 5)
#define A_MAKE_ALL (0x7fULL << 6) // char, dir, reg, sock, fifo, block, sym
#define A_REFER (1ULL << 13)      // ABI 2: move or link between folders
#define A_TRUNCATE (1ULL << 14)   // ABI 3
struct ruleset_attr { uint64_t handled_access_fs; };
struct path_beneath_attr { uint64_t allowed_access; int32_t parent_fd; } __attribute__((packed));

// ABI 1 refuses every move between two folders inside a lock, which would break ordinary work: no lock below 2.
#define MIN_ABI 2
#define MAX_MARKS 4096

enum kind { PROTECT, OWN, REMOVABLE };
static struct mark { char *path; enum kind kind; } marks[MAX_MARKS];
static int nmarks = 0;
static int ruleset = -1;
static uint64_t dir_access, file_access;
static int failed_rules = 0;

static int abi_version(void) {
    long abi = syscall(SYS_CREATE_RULESET, NULL, 0, 1);
    return abi < 0 ? 0 : (int)abi;
}

// is `path` strictly inside `dir`?
static int inside(const char *path, const char *dir) {
    size_t n = strlen(dir);
    if (n == 1) return path[1] != '\0';
    return strncmp(path, dir, n) == 0 && path[n] == '/';
}

static int has_mark(const char *path, enum kind kind) {
    for (int i = 0; i < nmarks; i++)
        if (marks[i].kind == kind && strcmp(marks[i].path, path) == 0) return 1;
    return 0;
}

// a protected or own folder strictly below `path`: then `path` can't be granted as a whole
static int has_below(const char *path) {
    for (int i = 0; i < nmarks; i++)
        if (marks[i].kind != REMOVABLE && inside(marks[i].path, path)) return 1;
    return 0;
}

// `name` under the folder `at`; `type` is what its listing said (DT_UNKNOWN: ask). A walk grants thousands of entries, so no extra syscall.
static void grant_at(int at, const char *name, unsigned char type, uint64_t only) {
    int fd = openat(at, name, O_PATH | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return; // gone, or unreachable: it stays refused
    if (type == DT_UNKNOWN) {
        struct stat st;
        type = fstat(fd, &st) != 0 || S_ISLNK(st.st_mode) ? DT_LNK : S_ISDIR(st.st_mode) ? DT_DIR : DT_REG;
    }
    if (type != DT_LNK) {
        struct path_beneath_attr rule = {.allowed_access = only ? only : (type == DT_DIR ? dir_access : file_access), .parent_fd = fd};
        if (syscall(SYS_ADD_RULE, ruleset, 1, &rule, 0) != 0) failed_rules++;
    }
    close(fd);
}

static void walk(const char *dir, int writable);

// `at` = the open folder `parent`, or AT_FDCWD with full paths
static void visit(int at, const char *parent, const char *name, unsigned char type, int writable) {
    char path[PATH_MAX];
    if (snprintf(path, sizeof path, "%s/%s", strcmp(parent, "/") == 0 ? "" : parent, name) >= (int)sizeof path) return; // stays refused
    int w = has_mark(path, OWN) ? 1 : has_mark(path, PROTECT) ? 0 : writable;
    if (has_below(path)) walk(path, w);
    else if (w) grant_at(at, at == AT_FDCWD ? path : name, type, 0);
}

// grant what may be written below `dir`, which holds a mark and so is not granted itself
static void walk(const char *dir, int writable) {
    DIR *d = opendir(dir);
    if (!d) {
        // some boxes don't let a user list "/": name its usual entries (anything else there stays refused)
        static const char *top[] = {"bin", "boot", "dev", "etc", "home", "lib", "lib32", "lib64", "media", "mnt", "nix", "opt", "proc",
                                    "root", "run", "sbin", "snap", "srv", "sys", "tmp", "usr", "var", NULL};
        if (strcmp(dir, "/") == 0)
            for (int i = 0; top[i]; i++) visit(AT_FDCWD, dir, top[i], DT_UNKNOWN, writable);
        return;
    }
    struct dirent *e;
    while ((e = readdir(d))) {
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0 || e->d_type == DT_LNK) continue;
        visit(dirfd(d), dir, e->d_name, e->d_type, writable);
    }
    closedir(d);
}

// 0 = read, -1 = there is no policy, -2 = it can't be read
static int read_policy(const char *file) {
    FILE *f = fopen(file, "re");
    if (!f) return errno == ENOENT ? -1 : -2;
    char *line = NULL;
    size_t cap = 0;
    ssize_t n;
    int bad = 0;
    while ((n = getline(&line, &cap, f)) > 0) {
        if (line[n - 1] == '\n') line[--n] = '\0';
        char *path = strchr(line, ' ');
        if (!path || path[1] != '/') continue;
        *path++ = '\0';
        enum kind kind;
        if (strcmp(line, "protect") == 0) kind = PROTECT;
        else if (strcmp(line, "own") == 0) kind = OWN;
        else if (strcmp(line, "removable") == 0) kind = REMOVABLE;
        else continue;
        if (nmarks == MAX_MARKS || !(marks[nmarks].path = strdup(path))) { bad = 1; break; }
        marks[nmarks++].kind = kind;
    }
    if (ferror(f)) bad = 1;
    free(line);
    fclose(f);
    return bad ? -2 : 0;
}

static void not_applied(const char *why) {
    fprintf(stderr, "manta: the write lock couldn't be applied to this command (%s); it runs without it\n", why);
}

static void apply_lock(void) {
    const char *dir = getenv("MANTA_LOCK_DIR");
    const char *session = getenv("OPENCODE_SESSION_ID");
    if (!dir || !session || !*session || strchr(session, '/') || strchr(session, '.')) return;
    char *file;
    if (asprintf(&file, "%s/%s", dir, session) < 0) { not_applied("out of memory"); return; }
    int read = read_policy(file);
    free(file);
    if (read == -1) return;
    if (read != 0) { not_applied("its policy can't be read"); return; }
    int protects = 0;
    for (int i = 0; i < nmarks; i++) protects += marks[i].kind == PROTECT;
    if (!protects) return;
    int abi = abi_version();
    if (abi < MIN_ABI) return;
    uint64_t remove_access = A_REMOVE_DIR | A_REMOVE_FILE;
    file_access = A_WRITE_FILE | (abi >= 3 ? A_TRUNCATE : 0);
    dir_access = file_access | remove_access | A_MAKE_ALL | A_REFER;
    struct ruleset_attr attr = {.handled_access_fs = dir_access};
    ruleset = (int)syscall(SYS_CREATE_RULESET, &attr, sizeof attr, 0);
    if (ruleset < 0) { not_applied(strerror(errno)); return; }
    walk("/", 1);
    for (int i = 0; i < nmarks; i++) {
        // an own folder under a parent that can't be listed is not met by the walk
        if (marks[i].kind == OWN && !has_below(marks[i].path)) grant_at(AT_FDCWD, marks[i].path, DT_UNKNOWN, 0);
        if (marks[i].kind == REMOVABLE) grant_at(AT_FDCWD, marks[i].path, DT_DIR, A_REMOVE_DIR);
    }
    if (failed_rules) not_applied("a folder couldn't be added");
    else if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 || syscall(SYS_RESTRICT_SELF, ruleset, 0) != 0) not_applied(strerror(errno));
    close(ruleset);
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--abi") == 0) {
        printf("%d\n", abi_version());
        return 0;
    }
    const char *shell = getenv("MANTA_LOCK_SHELL");
    char *real = strdup(shell && shell[0] == '/' ? shell : "/bin/sh");
    if (!real) { perror("shell-lock"); return 127; }
    apply_lock();
    unsetenv("MANTA_LOCK_DIR");
    unsetenv("MANTA_LOCK_SHELL");
    argv[0] = real;
    execv(real, argv);
    fprintf(stderr, "shell-lock: %s: %s\n", real, strerror(errno));
    return 127;
}
