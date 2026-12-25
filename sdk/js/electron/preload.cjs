// Added to the game's pages by setupCondensate(); works in sandboxed windows.
const { contextBridge, ipcRenderer } = require("electron");

const bridge = {
  connection: () => ipcRenderer.invoke("condensate:connection"),
  capture: () => ipcRenderer.invoke("condensate:capture"),
};
if (process.contextIsolated) contextBridge.exposeInMainWorld("condensateBridge", bridge);
else window.condensateBridge = bridge;
