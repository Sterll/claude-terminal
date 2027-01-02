const { ipcRenderer, contextBridge } = require('electron');

// The overlay drawn over a frozen screen (windows/CaptureWindow.js). It gets its
// own display's image and answers with a rectangle; it never sees the others.
contextBridge.exposeInMainWorld('captureAPI', {
  frame: () => ipcRenderer.invoke('capture-overlay:frame'),
  ready: () => ipcRenderer.send('capture-overlay:ready'),
  done: (selection) => ipcRenderer.send('capture-overlay:done', selection),
  cancel: () => ipcRenderer.send('capture-overlay:cancel'),
});
