const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tdms', {
  appName: 'TDMS',
  platform: process.platform,
  chooseFolder: () => ipcRenderer.invoke('tdms:choose-folder'),
  discoverRoot: (path) => ipcRenderer.invoke('tdms:discover-root', path),
  addRoot: (path) => ipcRenderer.invoke('tdms:add-root', path),
  listRoots: () => ipcRenderer.invoke('tdms:list-roots'),
  rootScanHistory: () => ipcRenderer.invoke('tdms:root-scan-history'),
  scanRoot: (path) => ipcRenderer.invoke('tdms:scan-root', path),
  setRootMonitoring: (id, enabled) => ipcRenderer.invoke('tdms:update-root-monitoring', id, enabled),
  removeRoot: (id) => ipcRenderer.invoke('tdms:remove-root', id),
  listQualifications: (category) => ipcRenderer.invoke('tdms:list-qualifications', category),
  dashboardSummary: () => ipcRenderer.invoke('tdms:dashboard-summary'),
  chooseUploadFiles: () => ipcRenderer.invoke('tdms:choose-upload-files'),
  scan: (folder) => ipcRenderer.invoke('tdms:scan', folder),
  listDocuments: (filters) => ipcRenderer.invoke('tdms:list', filters),
  getDocument: (id) => ipcRenderer.invoke('tdms:get-document', id),
  processDocument: (id) => ipcRenderer.invoke('tdms:process', id),
  search: (query, filters) => ipcRenderer.invoke('tdms:search', query, filters),
  setCategory: (id, category) => ipcRenderer.invoke('tdms:set-category', id, category),
  updateMetadata: (id, fields) => ipcRenderer.invoke('tdms:update-metadata', id, fields),
  setReviewStatus: (id, status) => ipcRenderer.invoke('tdms:set-review-status', id, status),
  listFolders: () => ipcRenderer.invoke('tdms:list-folders'),
  listScanHistory: () => ipcRenderer.invoke('tdms:scan-history'),
  addFolder: (path, category) => ipcRenderer.invoke('tdms:add-folder', path, category),
  updateFolder: (id, fields) => ipcRenderer.invoke('tdms:update-folder', id, fields),
  removeFolder: (id) => ipcRenderer.invoke('tdms:remove-folder', id),
  uploadFiles: (paths, category, decisions) => ipcRenderer.invoke('tdms:upload-files', paths, category, decisions),
  openDocument: (id) => ipcRenderer.invoke('tdms:open-document', id),
  previewDocument: (id, page) => ipcRenderer.invoke('tdms:preview-document', id, page),
  printDocument: (id) => ipcRenderer.invoke('tdms:print-document', id),
  removeDocument: (id) => ipcRenderer.invoke('tdms:remove-document', id),
  cleanupUnavailable: () => ipcRenderer.invoke('tdms:cleanup-unavailable'),
  getSettings: () => ipcRenderer.invoke('tdms:get-settings'),
  setSettings: (settings) => ipcRenderer.invoke('tdms:set-settings', settings),
  backupDatabase: () => ipcRenderer.invoke('tdms:backup-database'),
  restoreDatabase: () => ipcRenderer.invoke('tdms:restore-database'),
  rebuildSearchIndex: () => ipcRenderer.invoke('tdms:rebuild-index'),
  verifyHashes: (folder) => ipcRenderer.invoke('tdms:hashes', folder),
  onProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('tdms:progress', listener);
    return () => ipcRenderer.removeListener('tdms:progress', listener);
  }
});
