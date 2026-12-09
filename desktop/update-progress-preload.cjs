'use strict';
// Electron sandbox preloads may require electron only; do not import local modules here.
const { ipcRenderer } = require('electron');
window.addEventListener('DOMContentLoaded', () => {
  const el = (id) => document.getElementById(id);
  el('background').addEventListener('click', () => window.close());
  ipcRenderer.on('workbench:download-progress', (_event, { version, percent, status }) => {
    el('version').textContent = 'Server Workbench ' + version;
    el('status').textContent = status;
    const bar = el('bar');
    if (percent === null) { bar.removeAttribute('value'); el('percent').textContent = ''; }
    else { bar.value = percent; el('percent').textContent = percent + '%'; }
  });
});
