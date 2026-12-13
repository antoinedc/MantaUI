import { useEffect, useRef, useState } from "react";
import { Terminal as XTerm, type ILink } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { getMantaPreload } from "./preloadAccess";
import { externalUrlOrNull } from "../shared/externalUrl.mjs";
import { IS_MAC } from "./platform";
import { PREVIEW_PATH_EVENT } from "./explorer/types";
import { terminalPassesSidebarKey } from "./explorer/layout";
import { terminalShortcut } from "./chatUtils";
import { useResolvedTheme } from "./theme";
import { useStore } from "./store";

/**
 * Handle an OSC 52 escape sequence: decode the base64 payload and write the
 * result to the system clipboard. Routes through the typed preload accessor
 * on desktop (Electron IPC → main-process clipboard), falling back to
 * `navigator.clipboard` on mobile/web where there is no preload.
 *
 * Returns true if the sequence was handled (valid payload, decode succeeded),
 * false otherwise (no `;` separator, query request `?`, or decode failure).
 * Pure: no DOM, no side effects beyond the clipboard write. Testable in
 * isolation by passing a custom clipboard writer.
 */
export function handleOsc52(
  data: string,
  writeText: (text: string) => void | Promise<void>,
): boolean {
  const semi = data.indexOf(";");
  if (semi < 0) return false;
  const payload = data.slice(semi + 1);
  if (!payload || payload === "?") return false;
  try {
    const text = atob(payload);
    writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where an OSC 8 link goes. On the desktop the Electron preload is called
 * directly so its rejection (a refused address, no handler) reaches the caller:
 * `window.api.openExternal` (the HTTP adapter) swallows a preload failure and
 * retries through `window.open`, which the main process denies, then resolves,
 * so the error would never show. Web/mobile has no preload: the adapter's
 * `window.open` is the right opener there.
 */
export function openTerminalLinkExternally(url: string): Promise<void> {
  const preload = getMantaPreload();
  return preload ? preload.openExternal(url) : window.api.openExternal(url);
}

/**
 * Open a link the terminal output carries as an OSC 8 hyperlink (`claude auth
 * login` prints its sign-in link that way). Without a handler, xterm's default
 * asks for confirmation and then calls `window.open()` with NO url, which the
 * Electron main process denies (`about:blank` is not http/https): the click
 * silently does nothing.
 *
 * The address is parsed with the shared http/https policy (the one the main
 * process applies again at the openExternal bridge); a prefix test would let
 * `https://` through. A refused address or a failed open is reported through
 * `report`, so the click never ends in silence.
 */
export function openTerminalHyperlink(
  uri: string,
  open: (url: string) => Promise<void>,
  report: (message: string) => void,
): boolean {
  const url = externalUrlOrNull(uri);
  if (!url) {
    report("Couldn't open this link: it isn't a valid web address.");
    return false;
  }
  // The message is fixed text: the failure's own message can carry the address,
  // and a sign-in link holds a one-time authorization state.
  open(url.href).catch(() => {
    report("Couldn't open the link in your browser. Check your default browser, then click the link again.");
  });
  return true;
}

type Props = {
  sessionKey: string; // stable per-session-mode id (`${opencodeSessionId}:${modeId}`)
  cwd: string;        // working dir for the shell/CLI
  active: boolean;
  // Present only when this Terminal is an AI CLI TUI launch mode (BET-138
  // refinement). Absent = plain login shell (base "terminal" mode).
  launcher?: { id: string; flags?: Record<string, boolean> };
  // BET-347: set iff this Terminal is a window Manta did not create (a
  // pre-existing tmux session). The server then runs `tmux attach-session
  // -t <target>` instead of spawning a fresh shell. Format matches
  // killWindow/selectWindow/renameWindow in src/server/tmux.mjs.
  tmuxTarget?: string;
};

const THEME = {
  background: "#0B1020",
  foreground: "#F8FAFC",
  cursor: "#F8FAFC",
  cursorAccent: "#0B1020",
  selectionBackground: "#1740AE",
  black: "#12182F",
  red: "#ff6b6b",
  green: "#7bd88f",
  yellow: "#ffd866",
  blue: "#5A88FF",
  magenta: "#ff7eb6",
  cyan: "#76e3ea",
  white: "#F8FAFC",
  brightBlack: "#33406B",
  brightRed: "#ff8585",
  brightGreen: "#9ee9aa",
  brightYellow: "#ffe28a",
  brightBlue: "#9bb4ff",
  brightMagenta: "#ff9ec9",
  brightCyan: "#9aedf2",
  brightWhite: "#ffffff",
};

export function Terminal({ sessionKey, cwd, active, launcher, tmuxTarget }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  // BET-723: upload / peek failures surface as global toasts, not native alert().
  const pushAppToast = useStore((s) => s.pushAppToast);
  // dragenter/leave fire for nested elements too — count depth so we only
  // hide the overlay when the cursor truly leaves the terminal area.
  const dragDepth = useRef(0);

  // BET-710: in-pane find bar. SearchAddon machinery already runs in the
  // xterm effect; this just swaps the broken modal input for an in-pane
  // overlay driving the same addon through searchRef.
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const findInputRef = useRef<HTMLInputElement | null>(null);

  // BET-409: the terminal pane stays dark in BOTH themes (no light xterm
  // theme). In light mode the pane is a fixed #0B1020 so a dark inset surface
  // reads deliberately inside a light window; in dark it uses --inset. The
  // surrounding chrome (sidebar/header/composer) follows the theme normally.
  // The hook re-themes the pane live when the app theme flips.
  const resolvedTheme = useResolvedTheme();

  // Focus the find input when the bar opens.
  useEffect(() => {
    if (findOpen) findInputRef.current?.focus();
  }, [findOpen]);

  useEffect(() => {
    if (!containerRef.current) return;

    const term = new XTerm({
      fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, Consolas, monospace",
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 100000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: THEME,
      linkHandler: {
        activate: (_event, uri) => {
          openTerminalHyperlink(
            uri,
            openTerminalLinkExternally,
            (message) => pushAppToast({ tone: "error", message }),
          );
        },
      },
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    // URLs → open in the user's default browser via Electron main.
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        getMantaPreload()?.openExternal(uri).catch((e) =>
          console.warn("openExternal failed:", e),
        );
      }),
    );

    // `?demo` URL flag (set by `scripts/shots.mjs` for the marketing screenshot
// harness) disables the xterm WebGL addon. WebGL paints into a GPU buffer
// whose final pixel readback can settle into one of two visually-identical
// states depending on canvas timing, which makes `shot-terminal.webp`
// byte-non-deterministic across runs. The DOM/canvas2d renderer xterm
// falls back to is byte-stable. Detection is at module scope so the flag is
// pinned for the lifetime of the renderer process — matches the same
// `isDemoMode` literal `src/renderer/main.tsx:50` reads once on boot.
const IS_DEMO = new URLSearchParams(window.location.search).has("demo");

// Absolute remote paths → click to scp-pull and open with the default app.
    // Match `/foo/bar...` or `~/foo/bar...`, only word-end terminators (so the
    // trailing `.` in "see /tmp/foo." doesn't get included). Requires at least
    // one path segment beyond the root, so bare `/tmp` or `~` won't match.
    const PATH_RE = /(?<![A-Za-z0-9])((?:~|\/)[A-Za-z0-9._/~-]*[A-Za-z0-9_-])/g;
    term.registerLinkProvider({
      provideLinks(lineNumber, callback) {
        const t = termRef.current;
        if (!t) return callback(undefined);
        const buf = t.buffer.active;
        const line = buf.getLine(lineNumber - 1);
        if (!line) return callback(undefined);
        const text = line.translateToString(true);
        const links: ILink[] = [];
        for (const m of text.matchAll(PATH_RE)) {
          const p = m[1];
          // Need ≥1 slash beyond the leading char so "/tmp" is skipped, "/tmp/x" matches.
          const slashes = (p.match(/\//g) || []).length;
          if ((p.startsWith("/") && slashes < 2) || (p.startsWith("~") && slashes < 1)) continue;
          const start = (m.index ?? 0) + m[0].length - p.length;
          links.push({
            range: {
              start: { x: start + 1, y: lineNumber },
              end: { x: start + p.length, y: lineNumber },
            },
            text: p,
            activate: () => {
              // The App opens the existing preview overlay for this box path
              // (its own error state covers a missing / unreadable file).
              window.dispatchEvent(new CustomEvent(PREVIEW_PATH_EVENT, { detail: { path: p } }));
            },
            decorations: { underline: true, pointerCursor: true },
          });
        }
        callback(links.length ? links : undefined);
      },
    });
    term.loadAddon(new Unicode11Addon());

    // OSC 52 handler — when the remote sends `\x1b]52;c;<base64>\x1b\\` (e.g.
    // from tmux's copy-pipe → script chain), decode and write to the Mac
    // clipboard via Electron's main-process clipboard module. We do this
    // ourselves instead of using @xterm/addon-clipboard because that addon
    // calls navigator.clipboard.writeText, which Electron silently blocks
    // for non-user-gesture writes (and OSC 52 arrives async, no gesture).
    //
    // On desktop (Electron), `getMantaPreload()?.clipboardWriteText` routes
    // through IPC to the main-process `clipboard.writeText`. On mobile/web
    // there is no preload, so we fall back to `navigator.clipboard` which
    // works in modern browsers (the browser grants clipboard write on
    // insecure contexts only after user gesture, but most mobile browsers
    // allow it from service-worker-registered PWAs and the Capacitor APK).
    term.parser.registerOscHandler(52, (data) => {
      console.log("[osc52]", JSON.stringify(data.slice(0, 120)));
      const handled = handleOsc52(data, (text) => {
        console.log("[osc52] -> clipboard:", JSON.stringify(text.slice(0, 80)));
        const preload = getMantaPreload();
        if (preload) {
          preload.clipboardWriteText(text);
        } else {
          navigator.clipboard.writeText(text).catch(() => {
            /* clipboard write failed — non-fatal, OSC 52 is best-effort */
          });
        }
      });
      return handled;
    });
    term.unicode.activeVersion = "11";

    term.open(containerRef.current);
    if (!IS_DEMO) {
      // Skip WebGL on demo builds — see IS_DEMO note above for the
      // determinism rationale. Real Electron sessions keep WebGL.
      try {
        term.loadAddon(new WebglAddon());
      } catch {
        /* webgl unavailable, fall back to canvas */
      }
    }

    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    let disposeEvents: (() => void) | null = null;
    let cancelled = false;

    requestAnimationFrame(() => {
      if (cancelled) return;
      try { fit.fit(); } catch { /* not ready, ResizeObserver will retry */ }
      const cols = term.cols || 80;
      const rows = term.rows || 24;
      window.api.ptySpawn({ sessionKey, cwd, cols, rows, launcher, tmuxTarget }).then(() => {
        if (cancelled) return;
        disposeEvents = window.api.onPtyEvent((e) => {
          if (e.sessionKey !== sessionKey) return;
          if (e.kind === "data") term.write(e.data);
          else if (e.kind === "exit")
            term.write(
              `\r\n\x1b[2m[shell exited: ${e.code ?? "?"}]\x1b[0m\r\n`,
            );
        });
      }).catch((e: unknown) => {
        if (cancelled) return;
        // M3: a failed spawn must be visible IN the pane — a blank terminal
        // reads as a hang. \r\n because xterm needs CRLF.
        term.write(
          `\r\n\x1b[31mFailed to start terminal: ${e instanceof Error ? e.message : String(e)}\x1b[0m\r\n`,
        );
      });
    });

    const onData = term.onData((data) => {
      window.api.ptyWrite(sessionKey, data);
    });

    // Skip fit while the container is hidden (display:none → contentRect is
     // 0×0). Without this guard, switching to another project would shrink
     // xterm to its minimum width, and any PTY output that arrived during the
     // hidden period would get stored in scrollback at that tiny width — the
     // "10% of available width" cramping when you came back.
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width < 50 || rect.height < 50) return;
      try {
        fit.fit();
        window.api.ptyResize(sessionKey, term.cols, term.rows);
      } catch {
        /* not ready */
      }
    });
    ro.observe(containerRef.current);

    // No custom wheel or mouse handlers. Mouse mode is left ON through the
    // pipeline (tmux + claude) to match native-terminal claude: wheel scrolls
    // claude's conversation, drag-select goes to claude. Cmd+C copies any
    // xterm.js-level selection (shell scrollback / Shift+drag).

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;

      // Shift+Enter → newline. xterm.js routes keys through a hidden textarea,
      // and the browser's default for Shift+Enter in a textarea is to insert a
      // literal newline that xterm then forwards as \n. Without preventDefault
      // claude sees that \n in addition to our \x1b\r, and one of them gets
      // treated as submit. preventDefault kills the textarea side; the manual
      // write below mirrors what iTerm2's /terminal-setup sends.
      if (ev.key === "Enter" && ev.shiftKey && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        ev.preventDefault();
        ev.stopPropagation();
        window.api.ptyWrite(sessionKey, "\x1b\r");
        return false;
      }

      // ⌘B hides / shows the app sidebar: xterm must not consume it, so it
      // reaches the window handler. (Off macOS plain Ctrl+B is tmux's prefix and
      // must reach the PTY — see terminalShortcut — so only ⌘B is passed through.)
      if (terminalPassesSidebarKey(ev, IS_MAC)) return false;

      // macOS: Cmd+C/V/F/K. Everywhere else: Ctrl+Shift+C/V/F/K. Plain Ctrl
      // on Windows/Linux is the application modifier and must reach the
      // process — see terminalShortcut's doc in chatUtils.ts.
      switch (terminalShortcut(ev, IS_MAC)) {
        case "copy": {
          const sel = term.getSelection();
          if (sel) {
            navigator.clipboard.writeText(sel).catch(() => {});
            return false;
          }
          return true;
        }
        case "paste":
          navigator.clipboard.readText().then((t) => {
            if (t) window.api.ptyWrite(sessionKey, t);
          });
          return false;
        case "find": {
          setFindOpen(true);
          return false;
        }
        case "clear":
          term.clear();
          return false;
        default:
          return true;
      }
    });

    return () => {
      cancelled = true;
      onData.dispose();
      ro.disconnect();
      disposeEvents?.();
      term.dispose();
      // Don't kill the PTY here — keep the shell/CLI alive across remounts so
      // switching back to Terminal mode doesn't reconnect. ptySpawn reuses an
      // existing entry, so this is safe.
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
    };
  }, [sessionKey]);

  useEffect(() => {
    if (!active) return;
    // First frame: focus immediately. Cheap.
    const raf = requestAnimationFrame(() => {
      try { termRef.current?.focus(); } catch { /* noop */ }
    });
    // After layout settles: refit + force a reflow cycle.
    //
    // xterm.js's reflow only un-wraps lines when widening *enough* that they
    // fit. A simple "shrink by 1 then restore" doesn't actually coalesce
    // anything because there are no lines >cols-1 to merge. Going wider first
    // forces multi-line wrapped sequences to merge back into single lines;
    // shrinking back to current width then re-wraps them at the right width.
    // tmux also gets two SIGWINCHs and repaints its visible screen.
    const t = setTimeout(() => {
      try {
        fitRef.current?.fit();
        const term = termRef.current;
        if (!term) return;
        const { cols, rows } = term;
        const wide = Math.max(cols * 2, cols + 200);
        term.resize(wide, rows);
        window.api.ptyResize(sessionKey, wide, rows);
        requestAnimationFrame(() => {
          const t2 = termRef.current;
          if (!t2) return;
          t2.resize(cols, rows);
          window.api.ptyResize(sessionKey, cols, rows);
          t2.focus();
        });
      } catch {
        /* not ready */
      }
    }, 50);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
    };
  }, [active, sessionKey]);

  const isFileDrag = (e: React.DragEvent) =>
    Array.from(e.dataTransfer.types).includes("Files");

  const onDragEnter = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth.current++;
    setDragOver(true);
  };
  const onDragLeave = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragOver(false);
  };
  const onDragOver = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDrop = async (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;
    // Two transports, per file: an OS path (Electron preload webUtils) rides
    // the batch scp bridge; no path (desktop HTTP mode / browser —
    // getPathForFile returns "") falls back to shipping the File's bytes via
    // uploadBuffer, same as ChatPanel's drop/paste byte path.
    const withPaths: string[] = [];
    const byteFiles: File[] = [];
    for (const f of files) {
      const lp = window.api.getPathForFile(f);
      if (lp) withPaths.push(lp);
      else byteFiles.push(f);
    }
    setUploading(true);
    try {
      const remotePaths: string[] = [];
      if (withPaths.length > 0) {
        remotePaths.push(
          ...(await window.api.uploadFiles({ projectName: sessionKey, localPaths: withPaths })),
        );
      }
      for (const f of byteFiles) {
        const buffer = await f.arrayBuffer();
        remotePaths.push(
          await window.api.uploadBuffer({ projectName: sessionKey, filename: f.name, buffer }),
        );
      }
      const uploaded = remotePaths.filter((p) => p);
      if (uploaded.length === 0) return;
      const text = uploaded.map(quoteForPrompt).join(" ") + " ";
      window.api.ptyWrite(sessionKey, text);
      termRef.current?.focus();
    } catch (err) {
      pushAppToast({ tone: "error", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setUploading(false);
    }
  };

  const closeFind = () => {
    setFindOpen(false);
    setFindQuery("");
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  };

  return (
    <div
      className="relative h-full w-full"
      style={{ display: active ? "block" : "none" }}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div
        ref={containerRef}
        className="h-full w-full outline-none"
        style={{
          // BET-409: terminal stays dark in both themes — fixed #0B1020 in
          // light, var(--inset) in dark — framed as an inset surface.
          background: resolvedTheme === "light" ? "#0B1020" : "var(--inset)",
          border: "1px solid var(--border)",
          boxShadow: "inset 0 1px 0 rgba(255, 255, 255, .04)",
        }}
        onMouseDown={() => termRef.current?.focus()}
      />
      {(dragOver || uploading) && (
        <div className="absolute inset-2 z-10 flex items-center justify-center rounded-sm border-2 border-dashed border-accent bg-bg/70 text-text text-body pointer-events-none">
          {uploading ? "Uploading…" : "Drop to share with Claude"}
        </div>
      )}
      {findOpen && (
        <div className="absolute top-2 right-2 z-20 flex items-center gap-1 rounded-sm border border-border bg-bg px-2 py-1 shadow-md">
          <input
            ref={findInputRef}
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              if (e.target.value) searchRef.current?.findNext(e.target.value, { incremental: true });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && e.shiftKey) {
                e.preventDefault();
                if (findQuery) searchRef.current?.findPrevious(findQuery);
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (findQuery) searchRef.current?.findNext(findQuery);
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeFind();
              }
            }}
            placeholder="Find…"
            className="w-40 bg-transparent text-body text-text outline-none placeholder:text-text-faint"
          />
          <button className="px-1 text-text-muted hover:text-text" title="Previous (Shift+Enter)"
            onClick={() => findQuery && searchRef.current?.findPrevious(findQuery)}>‹</button>
          <button className="px-1 text-text-muted hover:text-text" title="Next (Enter)"
            onClick={() => findQuery && searchRef.current?.findNext(findQuery)}>›</button>
          <button className="px-1 text-text-muted hover:text-text" title="Close (Esc)"
            onClick={closeFind}>×</button>
        </div>
      )}
    </div>
  );
}

// Bare path if it's safe shell-text, otherwise single-quote it. Claude reads
// the prompt as plain text and is tolerant of either form.
function quoteForPrompt(p: string): string {
  if (/^[A-Za-z0-9._/~@-]+$/.test(p)) return p;
  return `'${p.replace(/'/g, `'\\''`)}'`;
}
