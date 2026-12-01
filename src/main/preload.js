'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rdm', {
  call: (method, ...args) => ipcRenderer.invoke('rdm:call', method, ...args),
  on: (handler) => {
    const listener = (_e, name, payload) => handler(name, payload);
    ipcRenderer.on('rdm:event', listener);
    return () => ipcRenderer.removeListener('rdm:event', listener);
  },
});
