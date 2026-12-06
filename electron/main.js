// Electron main process: starts the local Node server (which manages the
// Claude Code ACP agent) and opens a window on it.
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
let server;

async function createWindow() {
  server ??= await startServer({ dataDir: app.getPath("userData") });
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 820,
    minHeight: 520,
    title: "Claude ACP Desktop",
    backgroundColor: "#16161a",
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  // Keep navigation inside the app; open external links in the browser.
  const origin = new URL(server.url).origin;
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (new URL(url).origin !== origin) {
      e.preventDefault();
      if (/^https?:/.test(url)) shell.openExternal(url);
    }
  });

  await win.loadURL(server.url);
}

ipcMain.handle("pick-folder", async (event, defaultPath) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const res = await dialog.showOpenDialog(win, {
    title: "Choose a folder for Claude to work in",
    defaultPath: defaultPath || app.getPath("home"),
    properties: ["openDirectory", "createDirectory"],
  });
  return res.canceled ? null : res.filePaths[0];
});

ipcMain.handle("reveal-folder", (_e, p) => shell.openPath(p));

app.whenReady().then(createWindow);
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", () => server?.close());
