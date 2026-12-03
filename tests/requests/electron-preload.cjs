const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("testNativeBridge", { onEscape: cb => {
  const listener = () => cb(); ipcRenderer.on("requests:viewer-escape", listener);
  ipcRenderer.send("requests:viewer-active", true);
  return () => { ipcRenderer.removeListener("requests:viewer-escape", listener); ipcRenderer.send("requests:viewer-active", false); };
} });
