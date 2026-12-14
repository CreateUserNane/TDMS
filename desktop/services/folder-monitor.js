const { EventEmitter } = require('node:events');
const fs = require('node:fs');

// This service only reports that a selected folder changed. Application logic
// decides when to reconcile and is the only caller that writes scan results.
class FolderMonitor extends EventEmitter {
  constructor({ debounceMs = 700, reconcileMs = 15 * 60 * 1000 } = {}) {
    super();
    this.debounceMs = debounceMs;
    this.reconcileMs = reconcileMs;
    this.watchers = new Map();
    this.timers = new Map();
    this.interval = null;
  }
  watchFolder(folder) {
    this.watch(`folder:${folder.id}`,folder,event=>({folderId:folder.id,...event}));
  }
  watchRoot(root) {
    this.watch(`root:${root.id}`,root,event=>({rootId:root.id,...event}));
  }
  watch(key, target, eventFactory) {
    if (!target.monitoring_enabled || this.watchers.has(key)) return;
    try {
      const watcher = fs.watch(target.path, { recursive: true }, (_event, filename) => {
        const prior = this.timers.get(key);
        if (prior) clearTimeout(prior);
        this.timers.set(key, setTimeout(() => {
          this.timers.delete(key);
          this.emit('change', eventFactory({ path:target.path, filename:filename?.toString()||null }));
        }, this.debounceMs));
      });
      watcher.on('error', error => this.emit('error', { path: target.path, message: error.message }));
      this.watchers.set(key, watcher);
    } catch (error) { this.emit('error', { path: target.path, message: error.message }); }
  }
  removeFolder(id) {
    this.remove(`folder:${id}`);
  }
  removeRoot(id) {
    this.remove(`root:${id}`);
  }
  remove(key) {
    this.watchers.get(key)?.close(); this.watchers.delete(key);
    const timer = this.timers.get(key); if (timer) clearTimeout(timer); this.timers.delete(key);
  }
  startReconciliation() {
    if (!this.interval) this.interval = setInterval(() => this.emit('reconcile'), this.reconcileMs);
  }
  stop() {
    for (const key of this.watchers.keys()) this.remove(key);
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }
}

module.exports = { FolderMonitor };
