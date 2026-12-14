type TdmsCategory = 'Assessment Requirements' | 'Assessment Results' | 'Application Form' | 'Assessment Result';
type TdmsRootCategory = 'Application Form' | 'Assessment Result';
type TdmsReviewStatus = 'Verified' | 'Needs Review' | 'Extraction Failed' | 'Unavailable' | 'Not Required';

interface TdmsDocument {
  id: number; filename: string; original_path: string; extension: string; file_size: number;
  file_hash: string; category: TdmsCategory | null; qualification: string | null;
  assessment_date: string | null; assessor_name: string | null; extracted_text: string | null;
  extraction_status: string; review_status: string; available: number; modified_at: string | null;
  source_kind?: 'folder' | 'upload'; source_path?: string | null; folder_id?: number | null;
  created_at?: string | null; file_created_at?: string | null;
  detected_assessment_date?: string | null; detected_assessor_name?: string | null;
  verified_at?: string | null;
  extraction_confidence?: number | null; assessment_date_iso?: string | null;
  workflow_category?: TdmsRootCategory | null; application_date?: string | null; application_date_iso?: string | null;
  student_name?: string | null; date_folder_name?: string | null; page_count?: number | null; root_id?: number | null;
}
interface TdmsFolder { id: number; path: string; category: TdmsCategory; monitoring_enabled: number; include_subfolders: number; last_scanned_at: string | null; }
interface TdmsRoot { id:number; path:string; monitoring_enabled:number; last_scanned_at:string|null; created_at:string; }
interface TdmsDiscoveredCategory { category:TdmsRootCategory; name:string; path:string; files:number; qualifications:string[]; }
interface TdmsRootDiscovery { valid:boolean; path:string; categories:TdmsDiscoveredCategory[]; qualifications:Array<{category:TdmsRootCategory;name:string;files:number}>; dateFolders:Array<{category:TdmsRootCategory;name:string;date:string}>; supportedFiles:number; warnings:string[]; errors:Array<{path:string;message:string}>; message:string; }
interface TdmsRootActivity { id:number; root_id:number|null; path:string|null; started_at:string; finished_at:string; discovered:number; indexed:number; skipped:number; errors:number; }
interface TdmsScanActivity { id:number; path:string|null; started_at:string; finished_at:string; scanned:number; added:number; changed:number; missing:number; errors:number; }
interface TdmsPage { items: TdmsDocument[]; total: number; page: number; pageSize: number; }
interface TdmsFilters {
  query?: string; category?: TdmsCategory | ''; folderId?: number | ''; rootId?:number|''; qualification?: string; dateKind?:'application'|'assessment'; dateFrom?:string; dateTo?:string;
  assessor?: string; extension?: string; reviewStatus?: string; assessmentFrom?: string;
  assessmentTo?: string; createdFrom?: string; createdTo?: string; modifiedFrom?: string; modifiedTo?: string;
  sort?: string; direction?: 'asc' | 'desc'; page?: number; pageSize?: number;
}
interface TdmsScanResult {
  discovery?:TdmsRootDiscovery;
  files: Array<{ filename: string; path: string; extension: string; size: number; modified: string; parent: string; status: string }>;
  unsupported: Array<{ filename: string; path: string }>;
  errors: Array<{ path: string; message: string }>;
  summary: { scanned: number; unsupported: number; errors: number; new: number; changed: number; unchanged: number; missing: number; discovered?:number; indexed?:number; skipped?:number; processed?:number };
}
interface TdmsProgress { phase: 'counting'|'scanning'|'indexing'|'complete'|'failed'; current: number; total: number; percent: number|null; message: string; }
interface TdmsApi {
  appName: string; platform: string;
  chooseFolder(): Promise<string | null>;
  discoverRoot(path:string):Promise<TdmsRootDiscovery>;
  addRoot(path:string):Promise<{root:TdmsRoot;discovery:TdmsRootDiscovery}>;
  listRoots():Promise<TdmsRoot[]>;
  rootScanHistory():Promise<TdmsRootActivity[]>;
  scanRoot(path:string):Promise<TdmsScanResult>;
  setRootMonitoring(id:number,enabled:boolean):Promise<TdmsRoot>;
  removeRoot(id:number):Promise<{removed:boolean}>;
  listQualifications(category?:TdmsRootCategory|''):Promise<string[]>;
  dashboardSummary():Promise<{documents:number;applicationForms:number;assessmentResults:number;qualifications:number;roots:Array<Pick<TdmsRoot,'id'|'path'|'monitoring_enabled'|'last_scanned_at'>>;lastScan:Pick<TdmsRootActivity,'finished_at'|'discovered'|'indexed'|'skipped'|'errors'>|null}>;
  scan(folder: string): Promise<TdmsScanResult>;
  listDocuments(filters?: TdmsFilters): Promise<TdmsPage>;
  getDocument(id: number): Promise<TdmsDocument | null>;
  processDocument(id: number): Promise<TdmsDocument>;
  search(query: string, filters?: TdmsFilters): Promise<TdmsPage>;
  setCategory(id: number, category: TdmsCategory): Promise<TdmsDocument>;
  updateMetadata(id: number, fields: Partial<Pick<TdmsDocument, 'assessment_date' | 'assessor_name' | 'qualification'>>): Promise<TdmsDocument>;
  setReviewStatus(id: number, status: TdmsReviewStatus): Promise<TdmsDocument>;
  rebuildSearchIndex(): Promise<{ rebuilt: boolean }>;
  verifyHashes(folder: string): Promise<{ filesScanned: number; filesRead: number; errors: unknown[]; changed: unknown[] }>;
  listFolders(): Promise<TdmsFolder[]>;
  listScanHistory(): Promise<TdmsScanActivity[]>;
  addFolder(path: string, category: TdmsCategory): Promise<TdmsFolder>;
  updateFolder(id: number, fields: Partial<Pick<TdmsFolder, 'category' | 'monitoring_enabled' | 'include_subfolders'>>): Promise<TdmsFolder>;
  removeFolder(id: number): Promise<{ removed: boolean }>;
  chooseUploadFiles(): Promise<string[]>;
  uploadFiles(paths: string[], category: TdmsCategory, decisions?: Record<string, 'keep-both' | 'skip' | 'replace'>): Promise<Array<{ path: string; status: string; message?: string; warning?: string | null; conflict?: boolean }>>;
  openDocument(id: number): Promise<{ opened: boolean; message?: string }>;
  previewDocument(id: number,page?:number): Promise<{ mimeType: string; data: string; pageCount?:number; pageIndex?:number } | null>;
  printDocument(id: number): Promise<{ printed: boolean; message?: string }>;
  removeDocument(id: number): Promise<{ removed: boolean }>;
  cleanupUnavailable(): Promise<{ removed: number }>;
  getSettings(): Promise<Record<string, string>>;
  setSettings(settings: Record<string, string>): Promise<{ saved: boolean }>;
  backupDatabase(): Promise<{ path: string | null }>;
  restoreDatabase(): Promise<{ restored: boolean }>;
  onProgress(callback: (progress: TdmsProgress|string) => void): () => void;
}
interface Window { tdms: TdmsApi; }
