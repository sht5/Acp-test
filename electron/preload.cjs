// Exposes the few native capabilities the webview needs. Everything else
// goes over the WebSocket to the local server.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktop", {
  isElectron: true,
  pickFolder: (defaultPath) => ipcRenderer.invoke("pick-folder", defaultPath),
  revealFolder: (p) => ipcRenderer.invoke("reveal-folder", p),
});
