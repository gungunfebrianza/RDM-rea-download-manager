'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rdm', {
  call: (method, ...args) => ipcRenderer.invoke('rdm:call', method, ...args),
  on: (handler) => ipcRenderer.on('rdm:event', (_e, name, payload) => handler(name, payload)),
});
