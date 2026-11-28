"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("anystlDesktop", {
  onStatus(callback) {
    if (typeof callback !== "function") return;
    ipcRenderer.on("anystl:status", (_event, payload) => {
      callback(payload?.msg || "", payload?.detail || "");
    });
  },
  onError(callback) {
    if (typeof callback !== "function") return;
    ipcRenderer.on("anystl:error", (_event, payload) => {
      callback(payload?.msg || "Unknown startup error");
    });
  },
});
