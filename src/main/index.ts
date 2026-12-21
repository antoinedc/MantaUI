import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  shell,
} from "electron";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadConfig, saveConfig } from "./config.js";
import { claimPairing } from "./auth.js";
import { unpairBox } from "./unpair.js";
import {
  setPresenceProject,
  startDesktopPresence,
  stopDesktopPresence,
} from "./desktopPresence.js";
import {
  startDesktopNotifications,
  stopDesktopNotifications,
} from "./desktopNotify.js";
import {
  startServerUpdateForwarder,
  stopServerUpdateForwarder,
} from "./serverUpdateForwarder.js";
import {
  startCapExecutor,
  stopCapExecutor,
} from "./capExecutor.js";
import {
  startScreenshotDetector,
  stopScreenshotDetector,
  readClipboardImageBuffer,
} from "./screenshotDetector.js";
import { checkForUpdates } from "./autoUpdate.js";
import { titleBarOptions, titleBarOverlayUpdate } from "./windowChrome.js";
import {
  shouldAllowNavigation,
  externalUrlOrNull,
  openExternalChecked,
  installFrameNavigationGuard,
  isTrustedPageFrame,
  createLinkGate,
  openPageLinkChecked,
  capturePageCropChecked,
  PAGE_FRAME_RECT_SCRIPT,
  type LinkGate,
} from "./windowSecurity.js";
import { downloadFileToDownloads } from "./download.js";
import { registerInstallerHandlers } from "./installer/handlers.js";
import {
  resolveChannel,
  channelConfig,
} from "../shared/channel.mjs";
import { IPC, type AppConfig, type AuthClaimInput } from "../shared/types.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// Build-channel plumbing (BET-370). The baked value comes from electron-vite's
// `define` (electron.vite.config.ts) — the ambient declaration lives in
// src/main/buildDefines.d.ts. `resolveChannel` enforces the rule:
//   isPackaged === false → "dev"  (npm run dev has no notion of release)
//   otherwise             → bakedChannel if valid, else "prod" (never throws)
// All per-channel values (userDataDir, appName, urlScheme, ...) flow through
// `channelConfig(CHANNEL)` — there is no per-channel branch anywhere in this
// file.
const BAKED_CHANNEL =
  typeof __MANTA_CHANNEL__ === "string" ? __MANTA_CHANNEL__ : "prod";
const CHANNEL = resolveChannel(app.isPackaged, BAKED_CHANNEL);
const CHANNEL_CONFIG = channelConfig(CHANNEL);
// URL prefix used to recognise this channel's deep-link at every entry point
// (warm open-url, second-instance argv, cold-start process.argv). Built from
// the channel config — never a literal — so a future channel inherits the
// pattern without touching this file.
const PAIR_PREFIX = `${CHANNEL_CONFIG.urlScheme}://`;

let mainWindow: BrowserWindow | null = null;
let pageLinkGate: LinkGate | null = null;

/** The origin of a configured box address, or null (nothing paired, or not an address). */
function originOf(serverUrl: string | undefined): string | null {
  try {
    return serverUrl ? new URL(serverUrl).origin : null;
  } catch {
    return null;
  }
}
let config: AppConfig = { projects: [] };

function commit(next: Partial<AppConfig>): AppConfig {
  config = { ...config, ...next };
  saveConfig(config);
  return config;
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 500,
    backgroundColor: "#0B1020",
    ...titleBarOptions(process.platform),
    webPreferences: {
      preload: join(__dirname, "../preload/index.mjs"),
      // the preload also runs in sub-frames (pages), in its own isolated world, only to report a person's click on a link (preload/pageLinkReporter.ts); it exposes nothing to them
      nodeIntegrationInSubFrames: true,
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // BET-1324: deny any top-level navigation that leaves the app's own page
  // (a foreign URL replacing the whole window), and only hand http:/https:
  // URLs to the OS via openExternal. See windowSecurity.ts.
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!shouldAllowNavigation(mainWindow!.webContents.getURL(), url)) {
      event.preventDefault();
    }
  });
  // HTML artifacts: a page (or widget) runs in a sandboxed sub-frame that may load only its own page; a link or `location=` inside it goes nowhere. See windowSecurity.ts.
  installFrameNavigationGuard(mainWindow.webContents, () => ({ boxOrigin: originOf(config.serverUrl), appUrl: mainWindow?.webContents.getURL() ?? "" }));
  // The links a page may open in the system browser are decided here, from the trusted clicks the preload reports out of the page's frame (windowSecurity.ts), never from what the page says.
  pageLinkGate = createLinkGate();
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const external = externalUrlOrNull(url);
    if (external) shell.openExternal(external.href);
    return { action: "deny" };
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

// Pin userData to a stable directory BEFORE setName() (Electron otherwise
// derives it from the app name, which would repoint it whenever the name
// changes). Per-channel: dev uses `manta-dev`, staging uses `manta-staging`,
// prod uses `manta` — so each channel's install runs fully isolated from
// the others (its own config.json, pairing, sessions, settings).
app.setPath("userData", join(app.getPath("appData"), CHANNEL_CONFIG.userDataDir));

// ---------------------------------------------------------------------------
// <scheme>:// deep-link pairing (protocol handler). The scheme name comes
// from the build channel — prod registers `manta`, staging `manta-staging`,
// dev `manta-dev` — so an OS can hand the same URL prefix to whichever
// channel owns it.
//
// Registration + capture live in main; parsing/validation happens renderer-
// side with the same parsePairPayload the PairStep paste field uses, so
// there is exactly ONE parser for the wire format.
//
// All three channels register. Dev's `manta-dev://` registration is
// best-effort and warm-only (rule 6): npm run dev reuses the shared
// node_modules/electron bundle, so the scheme resolves to generic Electron
// and `npm install` clobbers it. Register anyway — warm delivery to a
// running dev instance works, and the registration is harmless.
// ---------------------------------------------------------------------------
app.setAsDefaultProtocolClient(CHANNEL_CONFIG.urlScheme);

let pendingPairUrl: string | null = null;

function deliverPairLink(url: string): void {
  if (typeof url !== "string" || !url.startsWith(PAIR_PREFIX)) return;
  if (mainWindow && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send(IPC.pairLinkReceived, url);
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else {
    // window not up yet (cold start) — flushed from the did-finish-load hook
    pendingPairUrl = url;
  }
}

// macOS delivers protocol URLs via open-url (warm AND cold start — cold-start
// delivery arrives before ready, which is why pendingPairUrl exists).
app.on("open-url", (event, url) => {
  event.preventDefault();
  deliverPairLink(url);
});

// Windows/Linux deliver protocol URLs as argv of a SECOND instance; the lock
// forwards them to the running one.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    const url = argv.find((a) => a.startsWith(PAIR_PREFIX));
    if (url) deliverPairLink(url);
  });
}

// Set the app name as early as possible (before `ready`). This drives the
// product name shown in the macOS menu bar, the dock, AND — for packaged
// builds — the source name on OS notifications (otherwise the renderer's
// Web Notification API attributes them to the bundle, i.e. "Electron" in dev).
// `appUserModelId` does the equivalent for Windows toast attribution.
app.setName(CHANNEL_CONFIG.appName);
// Windows toast attribution: per-channel AUMID so a prod and a staging install
// on the same Windows box don't share a single taskbar group / notification
// source. Dev falls back to the prod id because the spec marks dev's
// electron-builder appId "n/a" (dev never builds), which leaves no value to
// source from the table — same effective behaviour as before this PR.
app.setAppUserModelId(
  CHANNEL_CONFIG.electronBuilderAppId ?? "com.antoinedc.mantaui",
);

app.whenReady().then(() => {
  config = loadConfig();
  registerHandlers();
  // Dev-only: packaged builds get their dock icon from electron-builder
  // (assets/icon.icns). In dev the Electron binary has no icon, so the dock
  // shows the generic Electron icon + "Electron" tooltip. Set it at runtime
  // from the PNG so the dev dock matches the packaged app. app.isPackaged is
  // false in dev; app.dock only exists on macOS.
  if (!app.isPackaged && process.platform === "darwin" && app.dock) {
    const icon = nativeImage.createFromPath(
      join(__dirname, "../../assets/icons/512x512.png"),
    );
    if (!icon.isEmpty()) app.dock.setIcon(icon);
  }
  createWindow();
  // Defer poller start until renderer is ready to receive events.
  mainWindow?.webContents.once("did-finish-load", () => {
    // Deep-link cold start: macOS parked the URL in pendingPairUrl (open-url
    // fires pre-ready); Windows/Linux pass it in this process's argv.
    const argvPairUrl = process.argv.find((a) => a.startsWith(PAIR_PREFIX)) ?? null;
    const coldPairUrl = pendingPairUrl ?? argvPairUrl;
    pendingPairUrl = null;
    if (coldPairUrl) {
      mainWindow?.webContents.send(IPC.pairLinkReceived, coldPairUrl);
    }
    startScreenshotDetector((channel, payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, payload);
      }
    });
    // Report desktop focus to the mobile server so it suppresses redundant
    // mobile "done" pushes while the user is active on desktop.
    startDesktopPresence(() => config);
    // Receive desktop OS-notification directives from manta-server's router
    // (over direct HTTPS) and forward them to the renderer.
    startDesktopNotifications(
      () => config,
      (payload) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC.desktopNotify, payload);
        }
      },
    );
    // Server-update available (BET-225 stage 3): the box polls its
    // /updates/server.json manifest, publishes a `serverUpdateAvailable`
    // bus event when a newer version appears, and the desktop renderer
    // shows a "Server update available" bar. Same SSE→IPC relay pattern
    // as startDesktopNotifications (one-kind filter on the busConsumer).
    startServerUpdateForwarder(
      () => config,
      (payload) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC.serverUpdateAvailable, payload);
        }
      },
    );
    // Capability executor (BET-183 / BET-185 / BET-190): when enabled in
    // Settings, this Mac subscribes to manta-server's bus and runs the YAML
    // plugins it finds under ~/.manta/plugins/. startCapExecutor is a
    // no-op when pluginsEnabled is off.
    startCapExecutor(() => config);
    // Defer update check until after the renderer is ready (avoids blocking startup).
    // electron-updater skips the check in dev mode (unpacked app).
    setTimeout(() => checkForUpdates(), 5000);
    // BET-225 stage 3 (Part B): also re-check for updates every 6 hours
    // so a long-lived install learns about new versions without restarting.
    // Plain setInterval with .unref() — same pattern as the other periodic
    // tasks in this file (screenshotClipboardTimer). No config flag —
    // always on. Dev-mode checkForUpdates() is a no-op so the timer costs
    // ~nothing in development.
    const sixHourTimer = setInterval(() => checkForUpdates(), 6 * 60 * 60 * 1000);
    sixHourTimer.unref();
  });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  stopScreenshotDetector();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  stopScreenshotDetector();
  stopDesktopPresence();
  stopDesktopNotifications();
  stopServerUpdateForwarder();
  stopCapExecutor();
});

function registerHandlers(): void {

  // Read ONLY by main.tsx's boot sequence (`chooseDesktopTransport`), before
  // httpApi is installed as `window.api` — used to seed httpApi's
  // localStorage credentials from the desktop's local config.json (pairing
  // triple). Called directly on `window.__mantaPreload`, never through
  // `window.api` (which is httpApi post-boot and reaches config over
  // /rpc/config:get instead). See src/preload/index.ts and src/renderer/main.tsx.
  ipcMain.handle(IPC.configGet, () => config);

  // BET-225 stage 3 (Part C): returns the desktop app's own version via
  // Electron's `app.getVersion()` (reads the same package.json the server
  // uses for `server:version`). Renderer combines this with `minClient`
  // from getServerVersion via isClientTooOld to decide whether to render
  // the non-dismissible skew banner. Renderer-only — no equivalent on the
  // box server (it has its own version endpoint already).
  ipcMain.handle(IPC.clientVersion, () => ({ version: app.getVersion() }));

  // BET-207: `pluginsEnabled` is a Mac-machine-local toggle (controls
  // whether THIS Mac runs plugins). It MUST persist to the Mac-local
  // config the executor reads — NOT the box config that httpApi's
  // configUpdate writes. Handled here locally via commit() (same one-shot
  // pattern as configGet) so it works regardless of whether window.api is
  // the httpApi client. Renderer reaches these via the preload bridge,
  // not window.api.
  ipcMain.handle(IPC.pluginsGetEnabled, () => config.pluginsEnabled === true);
  ipcMain.handle(IPC.pluginsSetEnabled, (_e, value: boolean) => {
    commit({ pluginsEnabled: value === true });
  });

  // Clipboard write via Electron main — bypasses renderer permission restrictions
  // that silently block navigator.clipboard.writeText for non-user-gesture writes.
  ipcMain.handle(IPC.clipboardWriteText, (_e, text: string) => {
    clipboard.writeText(text);
  });

  // Read the current clipboard image as PNG bytes (called on demand after a
  // screenshotDetected push — we don't read full pixel data in the poller).
  ipcMain.handle(IPC.clipboardReadImage, () => {
    const buf = readClipboardImageBuffer();
    return buf ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : null;
  });

  // Read the current clipboard TEXT (BET-704: onboarding pair-link
  // clipboard prefill). PairStep calls this on mount + window focus to
  // offer a one-tap prefill when a pairing link is sitting in the
  // clipboard — never polled, never auto-claims.
  ipcMain.handle(IPC.clipboardReadText, () => clipboard.readText());

  // Read an arbitrary local (Mac) file's bytes. Used for Desktop screenshot
  // detection (screenshotDetected source:"file") — only main can touch the
  // OS filesystem; the renderer funnels the bytes into uploadBuffer from there.
  // `path` comes from our own fs.watch on the Desktop dir, not user input.
  ipcMain.handle(IPC.readLocalFile, async (_e, path: string) => {
    const buf = await readFile(path);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  });

  // Reveal a local file in Finder / the OS file manager. Expands a leading
  // `~/` against the user's home dir so callers can pass "shell-style" paths
  // (e.g. the Settings "Open plugins folder" button passes `~/.manta/plugins`)
  // — Electron's `shell.showItemInFolder` does NOT expand `~` itself, so
  // passing the literal string is a silent no-op. The folder's existence is
  // guarded so a stale/missing path no-ops instead of erroring to the renderer.
  ipcMain.handle(IPC.revealInFolder, (_e, localPath: string) => {
    if (!localPath) return;
    const abs = localPath.startsWith("~/")
      ? join(homedir(), localPath.slice(2))
      : localPath;
    if (!existsSync(abs)) return;
    shell.showItemInFolder(abs);
  });

  // Windows caption buttons follow the theme (renderer sends the resolved header
  // colours). Pure validation + the win32 gate live in windowChrome.ts.
  ipcMain.handle(IPC.setTitleBarOverlay, (e, colors: unknown) => {
    const overlay = titleBarOverlayUpdate(process.platform, colors);
    if (!overlay) {
      if (process.platform === "win32") console.warn("setTitleBarOverlay: refused non-#RRGGBB colours", colors);
      return;
    }
    BrowserWindow.fromWebContents(e.sender)?.setTitleBarOverlay(overlay);
  });

  // The project the window shows, for the presence beacon (work modes P9). Fire-and-forget by design: the next heartbeat repeats it.
  ipcMain.on(IPC.presenceProject, (_e, slug: unknown) => setPresenceProject(slug));

  ipcMain.handle(IPC.openExternal, (_e, url: string) =>
    openExternalChecked(url, (href) => shell.openExternal(href)),
  );
  // A person's click on a link inside a page frame, reported by the preload from the frame's isolated world (not the page's realm): recorded only from a page frame of the box directly under the app's own page.
  ipcMain.on(IPC.pageLinkClicked, (e, href: unknown) => {
    if (!pageLinkGate || !mainWindow || e.sender !== mainWindow.webContents || typeof href !== "string") return;
    if (isTrustedPageFrame(e.senderFrame, { boxOrigin: originOf(config.serverUrl), appUrl: mainWindow.webContents.getURL() })) pageLinkGate.noteLinkClick(href);
  });
  // A link a page (in its sandboxed frame) offered: opened only when the gate saw a real click on that link (windowSecurity.ts). Only the app's own page may ask.
  ipcMain.handle(IPC.pageOpenLink, (e, url: unknown) => {
    if (!pageLinkGate || !mainWindow || e.sender !== mainWindow.webContents || e.senderFrame !== mainWindow.webContents.mainFrame) return { opened: false };
    return openPageLinkChecked(pageLinkGate, url, (href) => shell.openExternal(href));
  });

  // A narrow screenshot of a spot of the open page panel (pinned feedback). Only the app's own page may ask; what may be taken is cut to the page's frame, never anything else (windowSecurity.ts).
  ipcMain.handle(IPC.pageCapture, (e, request: unknown) => {
    const contents = mainWindow?.webContents;
    if (!contents || e.sender !== contents || e.senderFrame !== contents.mainFrame) throw new Error("Refused: only the app's own page may take a screenshot of a page.");
    const trust = { boxOrigin: originOf(config.serverUrl), appUrl: contents.getURL() };
    return capturePageCropChecked({
      request,
      zoom: contents.getZoomFactor(),
      // a page frame of the box must really be there; where it is on screen comes from the app's own page, by a fixed script
      frameRect: async () => (contents.mainFrame.frames.some((f) => isTrustedPageFrame(f, trust)) ? ((await contents.mainFrame.executeJavaScript(PAGE_FRAME_RECT_SCRIPT)) as { x: number; y: number; width: number; height: number } | null) : null),
      capture: (rect) => contents.capturePage(rect),
    });
  });

  // BET-1156: the ONE desktop download-to-downloads path. Pulls
  // /api/download?path=<remotePath> with the live box token (read from config
  // here, never caller-supplied) and writes the bytes to downloadsDir (absent
  // → app.getPath("downloads")), deduping a name collision. Returns the saved
  // local absolute path, or "" on failure so the caller can keep a retry
  // affordance up. Every desktop download (toast Save, inline-media preview +
  // hover overlay, artifacts panel) funnels through this bridged path.
  ipcMain.handle(IPC.downloadFileToDownloads, async (_e, remotePath: string, filename: string) =>
    downloadFileToDownloads({
      serverUrl: config.serverUrl ?? "",
      boxToken: config.boxToken ?? "",
      downloadsDir: config.downloadsDir,
      defaultDir: app.getPath("downloads"),
      remotePath,
      filename,
    }),
  );

  // BET-387: native file picker for the custom-host SSH installer panel's
  // "Identity file" field. Only main can spawn an OS dialog. Defaults the
  // picker to ~/.ssh/ (the overwhelmingly common location for the key a user
  // wants to pick here). Single-file selection; a cancel / no-selection close
  // returns { canceled:true } so the renderer can no-op without distinguishing
  // the two. Attaches to the focused window when one exists so the dialog is
  // modal to the app rather than free-floating.
  ipcMain.handle(IPC.dialogShowOpenFile, async () => {
    const opts: Electron.OpenDialogOptions = {
      properties: ["openFile"],
      defaultPath: join(homedir(), ".ssh"),
    };
    const parent = BrowserWindow.getFocusedWindow();
    const result = parent
      ? await dialog.showOpenDialog(parent, opts)
      : await dialog.showOpenDialog(opts);
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true as const };
    }
    return { canceled: false as const, path: result.filePaths[0] };
  });

  // Onboarding pairing (BET-49): POST <serverUrl>/auth/claim, and on success
  // persist { serverUrl, boxId, boxToken } to config (via commit — which also
  // saves config.json). Presence of the valid boxToken flips transport to
  // "http" on the renderer's next config read. Returns a classified outcome;
  // an auth failure is a normal { ok:false }, not a thrown IPC error.
  ipcMain.handle(IPC.authClaim, (_e, input: AuthClaimInput) =>
    claimPairing(input, (patch) => commit(patch)),
  );

  // BET-357 §2: "Remove this box from the device that holds the current
  // box_token". Reads the live { serverUrl, boxToken } from config (so the
  // renderer never holds a stale copy), DELETEs <serverUrl>/auth/revoke, and
  // — REGARDLESS of the remote outcome — clears the local config entry.
  // The unreachable-box path still succeeds locally per the spec; the
  // returned UnpairOutcome lets the renderer's Settings panel surface a
  // structured note when the remote revocation didn't happen.
  ipcMain.handle(IPC.authUnpair, async () => {
    const serverUrl = config.serverUrl ?? "";
    const boxToken = config.boxToken ?? "";
    const outcome = await unpairBox({ serverUrl, boxToken });
    // ALWAYS clear locally: config.ts is the single token writer (BET-355 §4).
    // Empty strings (not delete) so the field shape on disk stays stable
    // across saves — the schema migration in loadConfig doesn't need to
    // chase removed keys.
    commit({
      serverUrl: "",
      boxId: "",
      boxToken: "",
      projects: [],
    });
    return outcome;
  });

  // BET-355 (Stage 4): SSH installer flow. The channels exposed by
  // registerInstallerHandlers are the renderer's ONLY handle on the
  // installer module — main owns the SSH connection from start to
  // pairing-success, and the connection dies at pairing time. The
  // renderer never touches ssh itself (no preload API for it).
  // BET-372: pass main's `commit` so the auto-pair path persists via
  // the SAME writer as the manual claim path above (no circular
  // require, no second config writer).
  registerInstallerHandlers(() => mainWindow, commit);

}
