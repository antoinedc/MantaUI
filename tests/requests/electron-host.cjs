// Disposable host: no app config, pairing, providers, tmux or state directories.
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.whenReady().then(async () => {
  const { installRequestViewerGuard } = await import(path.resolve("out/request-policy.mjs"));
  const win = new BrowserWindow({ width: 1280, height: 900, webPreferences: { preload: path.join(__dirname, "electron-preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false } });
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
