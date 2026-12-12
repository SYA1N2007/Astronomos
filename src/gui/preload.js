'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('astro', {
  onEvent: (fn) => {
    const listener = (_e, payload) => fn(payload);
    ipcRenderer.on('agent:event', listener);
    return () => ipcRenderer.removeListener('agent:event', listener);
  },
  sessionList: () => ipcRenderer.invoke('session:list'),
  sessionHistory: (id) => ipcRenderer.invoke('session:history', id),
  sessionNew: () => ipcRenderer.invoke('session:new'),
  sessionClose: (id) => ipcRenderer.invoke('session:close', id),
  sessionRename: (id, title) => ipcRenderer.invoke('session:rename', { id, title }),
  send: (id, text) => ipcRenderer.invoke('message:send', { id, text }),
  abort: (id) => ipcRenderer.invoke('message:abort', id),
  queueList: (id) => ipcRenderer.invoke('message:queue', id),
  queueCancel: (id, queueId) => ipcRenderer.invoke('message:queue-cancel', { id, queueId }),
  queueClear: (id) => ipcRenderer.invoke('message:queue-clear', id),
  subagentList: (id) => ipcRenderer.invoke('subagent:list', id),
  subagentAbort: (id, subId) => ipcRenderer.invoke('subagent:abort', { id, subId }),
  modelInfo: (id) => ipcRenderer.invoke('model:info', id),
  modelList: (id) => ipcRenderer.invoke('model:models', id),
  modelSet: (id, model) => ipcRenderer.invoke('model:set', { id, model }),
  providerUse: (id, providerId) => ipcRenderer.invoke('provider:use', { id, providerId }),
  providerList: () => ipcRenderer.invoke('provider:list'),
  providerCatalog: () => ipcRenderer.invoke('provider:catalog'),
  providerAdd: (spec, catalogId) => ipcRenderer.invoke('provider:add', { spec, catalogId }),
  providerUpdate: (id, patch) => ipcRenderer.invoke('provider:update', { id, patch }),
  providerRemove: (id) => ipcRenderer.invoke('provider:remove', id),
  setPermission: (id, mode) => ipcRenderer.invoke('agent:permission', { id, mode }),
  setShell: (id, enabled) => ipcRenderer.invoke('agent:shell', { id, enabled }),
  setCaps: (id, caps) => ipcRenderer.invoke('agent:caps', { id, caps }),
  skillsList: (id) => ipcRenderer.invoke('skills:list', { id }),
  skillsToggle: (id, name, active) => ipcRenderer.invoke('skills:toggle', { id, name, active }),
  skillsInstall: (id) => ipcRenderer.invoke('skills:install', { id }),
  skillsRemove: (id, name) => ipcRenderer.invoke('skills:remove', { id, name }),
  uninstallInfo: () => ipcRenderer.invoke('app:uninstall-info'),
  uninstall: () => ipcRenderer.invoke('app:uninstall'),
  appInfo: () => ipcRenderer.invoke('app:info'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),

  undo: (id) => ipcRenderer.invoke('agent:undo', id),
  undoDepth: (id) => ipcRenderer.invoke('agent:undo-depth', id),
  approve: (id, approved) => ipcRenderer.invoke('approval:respond', { id, approved }),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
});
