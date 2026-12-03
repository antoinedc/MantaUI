// Disposable host: no app config, pairing, providers, tmux or state directories.
const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("node:path");
app.whenReady().then(async () => {
  const { installRequestViewerGuard } = await import(path.resolve("out/request-policy.mjs"));
  const native = process.env.REQUEST_NATIVE_PRELOAD === "1";
  if (native) {
    const { downloadRequestFile } = await import(path.resolve("out/request-download.mjs"));
    ipcMain.handle("requests:download", async (_event, input) => {
      const saved = await downloadRequestFile({ serverUrl: process.env.REQUEST_TEST_BOX, boxToken: process.env.REQUEST_TEST_TOKEN, defaultDir: process.env.REQUEST_TEST_DOWNLOADS }, input);
      global.requestSavedPath = saved; return saved;
    });
    // Headless fixture observes the actual native preload's Reveal IPC; native
    // Finder/Explorer presentation remains a separate platform gate.
    ipcMain.handle("shell:reveal-in-folder", (_event, saved) => { global.requestRevealedPath = saved; });
  }
  const win = new BrowserWindow({ width: 1280, height: 900, webPreferences: { preload: native ? path.resolve("out/preload/index.mjs") : path.join(__dirname, "electron-preload.cjs"), contextIsolation: true, sandbox: !native, nodeIntegration: false } });
  installRequestViewerGuard(win.webContents, () => process.env.REQUEST_TEST_BOX ?? "https://box.example");
  global.requestDeniedNavigations = 0;
  global.requestEscapeKeys = 0;
  win.webContents.on("before-input-event", (_event, input) => { if (input.key === "Escape" && input.type === "keyDown") global.requestEscapeKeys++; });
  win.webContents.on("will-frame-navigate", event => { if (event.defaultPrevented) global.requestDeniedNavigations++; });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => { if (url !== win.webContents.getURL()) event.preventDefault(); });
  await win.loadURL("about:blank");
});
app.on("window-all-closed", () => app.quit());
