import { Injectable, signal } from '@angular/core';

@Injectable({ providedIn: 'root' })
export class TdmsService {
  readonly scanProgress = signal<TdmsProgress|null>(null);
  readonly selectedFolders = signal<TdmsFolder[]|null>(null);
  readonly selectedRoot = signal<TdmsRoot|null>(null);
  private readonly progressListeners = new Set<(progress: TdmsProgress|string) => void>();

  constructor() {
    if (this.available) {
      this.api.onProgress(progress => {
        for (const listener of this.progressListeners) listener(progress);
        if (typeof progress === 'string') return;
        this.scanProgress.set(progress);
      });
    }
  }

  get available(): boolean { return typeof window !== 'undefined' && !!window.tdms; }
  private get api(): TdmsApi {
    if (!this.available) throw new Error('TDMS desktop services are only available in the Windows application.');
    return window.tdms;
  }
  list(filters: TdmsFilters = {}): Promise<TdmsPage> { return this.api.listDocuments(filters); }
  get(id: number): Promise<TdmsDocument | null> { return this.api.getDocument(id); }
  search(query: string, filters: TdmsFilters = {}): Promise<TdmsPage> { return this.api.search(query, filters); }
  cachedFolders(): TdmsFolder[] { return this.selectedFolders() ?? []; }
  async folders(): Promise<TdmsFolder[]> {
    const folders=await this.api.listFolders();
    this.selectedFolders.set(folders);
    return folders;
  }
  scanHistory(): Promise<TdmsScanActivity[]> { return this.api.listScanHistory(); }
  chooseFolder(): Promise<string | null> { return this.api.chooseFolder(); }
  discoverRoot(path:string):Promise<TdmsRootDiscovery>{return this.api.discoverRoot(path)}
  async listRoots():Promise<TdmsRoot[]>{const roots=await this.api.listRoots();this.selectedRoot.set(roots[0]||null);return roots}
  async addRoot(path:string):Promise<{root:TdmsRoot;discovery:TdmsRootDiscovery}>{const result=await this.api.addRoot(path);this.selectedRoot.set(result.root);return result}
  scanRoot(path:string):Promise<TdmsScanResult>{return this.api.scanRoot(path)}
  async setRootMonitoring(id:number,enabled:boolean):Promise<TdmsRoot>{const root=await this.api.setRootMonitoring(id,enabled);this.selectedRoot.set(root);return root}
  async removeRoot(id:number):Promise<{removed:boolean}>{const result=await this.api.removeRoot(id);if(this.selectedRoot()?.id===id)this.selectedRoot.set(null);return result}
  rootScanHistory():Promise<TdmsRootActivity[]>{return this.api.rootScanHistory()}
  qualifications(category?:TdmsRootCategory|''):Promise<string[]>{return this.api.listQualifications(category)}
  dashboardSummary():Promise<Awaited<ReturnType<TdmsApi['dashboardSummary']>>>{return this.api.dashboardSummary()}
  async addFolder(path: string, category: TdmsCategory): Promise<TdmsFolder> {
    const folder=await this.api.addFolder(path, category);
    const current=this.selectedFolders();
    this.selectedFolders.set(current ? [...current.filter(item=>item.id!==folder.id),folder] : [folder]);
    return folder;
  }
  async updateFolder(id: number, fields: Partial<Pick<TdmsFolder, 'category' | 'monitoring_enabled' | 'include_subfolders'>>): Promise<TdmsFolder> {
    const folder=await this.api.updateFolder(id, fields);
    const current=this.selectedFolders();
    if(current)this.selectedFolders.set(current.map(item=>item.id===id?folder:item));
    return folder;
  }
  async removeFolder(id: number): Promise<{ removed: boolean }> {
    const result=await this.api.removeFolder(id);
    const current=this.selectedFolders();
    if(current)this.selectedFolders.set(current.filter(item=>item.id!==id));
    return result;
  }
  scan(path: string): Promise<TdmsScanResult> { return this.api.scan(path); }
  process(id: number): Promise<TdmsDocument> { return this.api.processDocument(id); }
  category(id: number, value: TdmsCategory): Promise<TdmsDocument> { return this.api.setCategory(id, value); }
  metadata(id: number, fields: Partial<Pick<TdmsDocument, 'assessment_date' | 'assessor_name' | 'qualification'>>): Promise<TdmsDocument> { return this.api.updateMetadata(id, fields); }
  review(id: number, value: TdmsReviewStatus): Promise<TdmsDocument> { return this.api.setReviewStatus(id, value); }
  rebuildIndex(): Promise<{ rebuilt: boolean }> { return this.api.rebuildSearchIndex(); }
  chooseUploads(): Promise<string[]> { return this.api.chooseUploadFiles(); }
  upload(paths: string[], category: TdmsCategory, decisions?: Record<string, 'keep-both' | 'skip' | 'replace'>): Promise<Array<{ path: string; status: string; message?: string; warning?: string | null; conflict?: boolean }>> { return this.api.uploadFiles(paths, category, decisions); }
  open(id: number): Promise<{ opened: boolean; message?: string }> { return this.api.openDocument(id); }
  preview(id: number,page=0): Promise<{ mimeType: string; data: string; pageCount?:number; pageIndex?:number } | null> { return this.api.previewDocument(id,page); }
  print(id: number): Promise<{ printed: boolean; message?: string }> { return this.api.printDocument(id); }
  remove(id: number): Promise<{ removed: boolean }> { return this.api.removeDocument(id); }
  cleanupUnavailable(): Promise<{ removed: number }> { return this.api.cleanupUnavailable(); }
  settings(): Promise<Record<string, string>> { return this.api.getSettings(); }
  saveSettings(settings: Record<string, string>): Promise<{ saved: boolean }> { return this.api.setSettings(settings); }
  backup(): Promise<{ path: string | null }> { return this.api.backupDatabase(); }
  restore(): Promise<{ restored: boolean }> { return this.api.restoreDatabase(); }
  progress(callback: (progress: TdmsProgress|string) => void): () => void {
    this.progressListeners.add(callback);
    const current=this.scanProgress(); if(current)callback(current);
    return () => this.progressListeners.delete(callback);
  }
  clearScanProgress(): void { this.scanProgress.set(null); }
}
