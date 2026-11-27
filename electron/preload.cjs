const { contextBridge } = require("electron");
contextBridge.exposeInMainWorld("desktopInfo", Object.freeze({
  isDesktop: true,
  platform: process.platform,
  version: process.env.npm_package_version || "1.0.0"
}));
