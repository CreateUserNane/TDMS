const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const os = require('node:os');
const { fileURLToPath } = require('node:url');
const { extractDocument } = require('./services/document-processing');
const { FolderMonitor } = require('./services/folder-monitor');

const supported = new Set(['.tiff', '.tif', '.pdf', '.docx', '.jpg', '.jpeg', '.png']);
const categories = ['Assessment Requirements', 'Assessment Results'];
let database;
let databasePath;
const selectedFolders = new Set();
const pickedFolders = new Set();
const selectedUploadPaths = new Set();
const monitoringScans = new Set();
let folderMonitor;

class DatabaseService {
  constructor(filePath) {
    this.db = new DatabaseSync(filePath);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY,
        filename TEXT NOT NULL,
        original_path TEXT NOT NULL UNIQUE,
        extension TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        file_hash TEXT NOT NULL,
        category TEXT CHECK (category IS NULL OR category IN ('Assessment Requirements','Assessment Results')),
        qualification TEXT,
        assessment_date TEXT,
        assessor_name TEXT,
        extracted_text TEXT,
        extraction_status TEXT NOT NULL DEFAULT 'pending',
        review_status TEXT NOT NULL DEFAULT 'needs-review',
        last_indexed_at TEXT,
        modified_at TEXT,
        available INTEGER NOT NULL DEFAULT 1,
        source_kind TEXT NOT NULL DEFAULT 'folder',
        source_path TEXT,
        folder_id INTEGER,
        file_created_at TEXT,
        created_at TEXT,
        detected_assessment_date TEXT,
        detected_assessor_name TEXT,
        verified_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_documents_filename ON documents(filename);
      CREATE INDEX IF NOT EXISTS idx_documents_assessor ON documents(assessor_name);
      CREATE INDEX IF NOT EXISTS idx_documents_qualification ON documents(qualification);
      CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
        filename, extracted_text, assessor_name, qualification,
        content='documents', content_rowid='id'
      );
      CREATE TRIGGER IF NOT EXISTS documents_ai AFTER INSERT ON documents BEGIN
        INSERT INTO documents_fts(rowid,filename,extracted_text,assessor_name,qualification)
        VALUES(new.id,new.filename,coalesce(new.extracted_text,''),coalesce(new.assessor_name,''),coalesce(new.qualification,''));
      END;
      CREATE TRIGGER IF NOT EXISTS documents_ad AFTER DELETE ON documents BEGIN
        INSERT INTO documents_fts(documents_fts,rowid,filename,extracted_text,assessor_name,qualification)
        VALUES('delete',old.id,old.filename,coalesce(old.extracted_text,''),coalesce(old.assessor_name,''),coalesce(old.qualification,''));
      END;
      CREATE TRIGGER IF NOT EXISTS documents_au AFTER UPDATE ON documents BEGIN
        INSERT INTO documents_fts(documents_fts,rowid,filename,extracted_text,assessor_name,qualification)
        VALUES('delete',old.id,old.filename,coalesce(old.extracted_text,''),coalesce(old.assessor_name,''),coalesce(old.qualification,''));
        INSERT INTO documents_fts(rowid,filename,extracted_text,assessor_name,qualification)
        VALUES(new.id,new.filename,coalesce(new.extracted_text,''),coalesce(new.assessor_name,''),coalesce(new.qualification,''));
      END;
    `);
    this.migrate();
    this.upsert = this.db.prepare(`INSERT INTO documents
      (filename,original_path,extension,file_size,file_hash,modified_at,file_created_at,created_at,category,folder_id,source_kind,source_path,last_seen_scan,available)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)
      ON CONFLICT(original_path) DO UPDATE SET filename=excluded.filename, extension=excluded.extension,
      file_size=excluded.file_size,
      file_created_at=excluded.file_created_at,folder_id=coalesce(excluded.folder_id,documents.folder_id),
      category=coalesce(excluded.category,documents.category),
      extraction_status=CASE WHEN documents.file_hash<>excluded.file_hash THEN 'pending' ELSE documents.extraction_status END,
      extracted_text=CASE WHEN documents.file_hash<>excluded.file_hash THEN NULL ELSE documents.extracted_text END,
      assessment_date=CASE WHEN documents.file_hash<>excluded.file_hash THEN NULL ELSE documents.assessment_date END,
      assessor_name=CASE WHEN documents.file_hash<>excluded.file_hash THEN NULL ELSE documents.assessor_name END,
      detected_assessment_date=CASE WHEN documents.file_hash<>excluded.file_hash THEN NULL ELSE documents.detected_assessment_date END,
      detected_assessor_name=CASE WHEN documents.file_hash<>excluded.file_hash THEN NULL ELSE documents.detected_assessor_name END,
      qualification=CASE WHEN documents.file_hash<>excluded.file_hash THEN NULL ELSE documents.qualification END,
      extraction_confidence=CASE WHEN documents.file_hash<>excluded.file_hash THEN NULL ELSE documents.extraction_confidence END,
      review_status=CASE WHEN documents.file_hash<>excluded.file_hash OR documents.available=0 THEN 'Needs Review' ELSE documents.review_status END,
      verified_at=CASE WHEN documents.file_hash<>excluded.file_hash OR documents.available=0 THEN NULL ELSE documents.verified_at END,
      manual_override=CASE WHEN documents.file_hash<>excluded.file_hash THEN 0 ELSE documents.manual_override END,
      file_hash=excluded.file_hash,modified_at=excluded.modified_at,last_seen_scan=excluded.last_seen_scan,available=1`);
    this.getByPath = this.db.prepare('SELECT * FROM documents WHERE original_path=?');
    this.markMissing = this.db.prepare('UPDATE documents SET available=0 WHERE original_path=?');
  }
  migrate() {
    const currentVersion = this.db.prepare('PRAGMA user_version').get().user_version;
    if (currentVersion > 2) throw new Error(`Database schema version ${currentVersion} is newer than this TDMS build supports.`);
    const columns = new Set(this.db.prepare('PRAGMA table_info(documents)').all().map(row => row.name));
    const additions = {
      source_kind: "TEXT NOT NULL DEFAULT 'folder'",
      source_path: 'TEXT', folder_id: 'INTEGER', file_created_at: 'TEXT', created_at: 'TEXT',
      detected_assessment_date: 'TEXT', detected_assessor_name: 'TEXT', verified_at: 'TEXT', assessment_date_iso: 'TEXT', extraction_confidence: 'REAL', manual_override: 'INTEGER NOT NULL DEFAULT 0', last_seen_scan: 'TEXT'
      , workflow_category: 'TEXT', application_date: 'TEXT', application_date_iso: 'TEXT', student_name: 'TEXT', date_folder_name: 'TEXT', page_count: 'INTEGER', root_id: 'INTEGER'
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [name, definition] of Object.entries(additions)) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE documents ADD COLUMN ${name} ${definition}`);
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS selected_folders (
          id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE,
          category TEXT NOT NULL CHECK(category IN ('Assessment Requirements','Assessment Results')),
          monitoring_enabled INTEGER NOT NULL DEFAULT 1 CHECK(monitoring_enabled IN (0,1)),
          include_subfolders INTEGER NOT NULL DEFAULT 1 CHECK(include_subfolders IN (0,1)),
          last_scanned_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS selected_roots (
          id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE,
          monitoring_enabled INTEGER NOT NULL DEFAULT 1 CHECK(monitoring_enabled IN (0,1)),
          last_scanned_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS root_scan_history (
          id INTEGER PRIMARY KEY, root_id INTEGER REFERENCES selected_roots(id) ON DELETE SET NULL,
          started_at TEXT NOT NULL, finished_at TEXT NOT NULL, discovered INTEGER NOT NULL,
          indexed INTEGER NOT NULL, skipped INTEGER NOT NULL, errors INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS scan_history (
          id INTEGER PRIMARY KEY, folder_id INTEGER REFERENCES selected_folders(id) ON DELETE SET NULL, started_at TEXT NOT NULL,
          finished_at TEXT NOT NULL, scanned INTEGER NOT NULL, added INTEGER NOT NULL,
          changed INTEGER NOT NULL, missing INTEGER NOT NULL, errors INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_documents_category ON documents(category);
        CREATE INDEX IF NOT EXISTS idx_documents_review_status ON documents(review_status);
        CREATE INDEX IF NOT EXISTS idx_documents_assessment_date ON documents(assessment_date);
        CREATE INDEX IF NOT EXISTS idx_documents_modified_at ON documents(modified_at);
        CREATE INDEX IF NOT EXISTS idx_documents_file_created_at ON documents(file_created_at);
        CREATE INDEX IF NOT EXISTS idx_documents_assessment_date_iso ON documents(assessment_date_iso);
        CREATE INDEX IF NOT EXISTS idx_documents_folder_id ON documents(folder_id);
        CREATE INDEX IF NOT EXISTS idx_documents_file_hash ON documents(file_hash);
        CREATE INDEX IF NOT EXISTS idx_documents_extension ON documents(extension);
        CREATE INDEX IF NOT EXISTS idx_documents_application_date ON documents(application_date_iso);
        CREATE INDEX IF NOT EXISTS idx_documents_root_id ON documents(root_id);
        UPDATE documents SET created_at=coalesce(created_at,last_indexed_at,modified_at,CURRENT_TIMESTAMP);
        UPDATE documents SET source_path=original_path WHERE source_path IS NULL AND source_kind='folder';
        UPDATE documents SET detected_assessment_date=assessment_date WHERE detected_assessment_date IS NULL;
        UPDATE documents SET detected_assessor_name=assessor_name WHERE detected_assessor_name IS NULL;
        UPDATE documents SET review_status=CASE
          WHEN available=0 THEN 'Unavailable'
          WHEN review_status IN ('verified','Verified') THEN 'Verified'
          WHEN review_status IN ('extraction-failed','Extraction Failed') OR extraction_status LIKE 'error:%' THEN 'Extraction Failed'
          ELSE 'Needs Review' END;
        UPDATE documents SET workflow_category=category WHERE workflow_category IS NULL;
        PRAGMA user_version=2;
      `);
      const folderColumns = new Set(this.db.prepare('PRAGMA table_info(selected_folders)').all().map(row => row.name));
      if (!folderColumns.has('include_subfolders')) this.db.exec('ALTER TABLE selected_folders ADD COLUMN include_subfolders INTEGER NOT NULL DEFAULT 1');
      const dateUpdate=this.db.prepare('UPDATE documents SET assessment_date_iso=? WHERE id=?');
      for(const row of this.db.prepare('SELECT id,assessment_date FROM documents WHERE assessment_date_iso IS NULL AND assessment_date IS NOT NULL').all())dateUpdate.run(normalizeAssessmentDate(row.assessment_date),row.id);
      // Add a second derived index for folder metadata. The existing FTS5 index
      // and its triggers remain untouched for backward compatibility.
      if (currentVersion < 2) this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS documents_metadata_fts USING fts5(
          filename,qualification,workflow_category,application_date,assessment_date,student_name,
          content='documents',content_rowid='id'
        );
        CREATE TRIGGER IF NOT EXISTS documents_metadata_ai AFTER INSERT ON documents BEGIN
          INSERT INTO documents_metadata_fts(rowid,filename,qualification,workflow_category,application_date,assessment_date,student_name)
          VALUES(new.id,new.filename,coalesce(new.qualification,''),coalesce(new.workflow_category,''),coalesce(new.application_date,''),coalesce(new.assessment_date,''),coalesce(new.student_name,''));
        END;
        CREATE TRIGGER IF NOT EXISTS documents_metadata_ad AFTER DELETE ON documents BEGIN
          INSERT INTO documents_metadata_fts(documents_metadata_fts,rowid,filename,qualification,workflow_category,application_date,assessment_date,student_name)
          VALUES('delete',old.id,old.filename,coalesce(old.qualification,''),coalesce(old.workflow_category,''),coalesce(old.application_date,''),coalesce(old.assessment_date,''),coalesce(old.student_name,''));
        END;
        CREATE TRIGGER IF NOT EXISTS documents_metadata_au AFTER UPDATE ON documents BEGIN
          INSERT INTO documents_metadata_fts(documents_metadata_fts,rowid,filename,qualification,workflow_category,application_date,assessment_date,student_name)
          VALUES('delete',old.id,old.filename,coalesce(old.qualification,''),coalesce(old.workflow_category,''),coalesce(old.application_date,''),coalesce(old.assessment_date,''),coalesce(old.student_name,''));
          INSERT INTO documents_metadata_fts(rowid,filename,qualification,workflow_category,application_date,assessment_date,student_name)
          VALUES(new.id,new.filename,coalesce(new.qualification,''),coalesce(new.workflow_category,''),coalesce(new.application_date,''),coalesce(new.assessment_date,''),coalesce(new.student_name,''));
        END;
        INSERT INTO documents_metadata_fts(documents_metadata_fts) VALUES('rebuild');
      `);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  all() { return this.db.prepare('SELECT * FROM documents WHERE available=1 ORDER BY filename COLLATE NOCASE').all(); }
  get(id) { return this.db.prepare('SELECT * FROM documents WHERE id=?').get(id); }
  markUnavailable(id) { this.db.prepare("UPDATE documents SET available=0,review_status='Unavailable' WHERE id=?").run(id); return this.get(id); }
  query(filters = {}) {
    const page = Math.max(1, Number.isInteger(filters.page) ? filters.page : 1);
    const pageSize = Math.min(100, Math.max(1, Number.isInteger(filters.pageSize) ? filters.pageSize : 20));
    const where = ['1=1']; const values = [];
    const add = (sql, value) => { where.push(sql); values.push(value); };
    if (filters.category) add('coalesce(d.workflow_category,d.category)=?', filters.category);
    if (filters.folderId) add('d.folder_id=?', Number(filters.folderId));
    if (filters.rootId) add('d.root_id=?', Number(filters.rootId));
    if (filters.extension) add('lower(d.extension)=?', String(filters.extension).toLowerCase());
    if (filters.qualification) add("d.qualification LIKE ? ESCAPE '\\'", `%${escapeLike(filters.qualification)}%`);
    if (filters.assessor) add("d.assessor_name LIKE ? ESCAPE '\\'", `%${escapeLike(filters.assessor)}%`);
    if (filters.reviewStatus) add('d.review_status=?', filters.reviewStatus);
    const workflowDateField = filters.dateKind === 'application' || filters.category === 'Application Form' ? 'application_date_iso' : 'assessment_date_iso';
    for (const [field, from, to] of [[workflowDateField, filters.dateFrom || filters.assessmentFrom, filters.dateTo || filters.assessmentTo], ['file_created_at', filters.createdFrom, filters.createdTo], ['modified_at', filters.modifiedFrom, filters.modifiedTo]]) {
      if (from) add(`date(d.${field})>=date(?)`, from);
      if (to) add(`date(d.${field})<=date(?)`, to);
    }
    const query = typeof filters.query === 'string' ? filters.query.trim() : '';
    const sortFields = { filename: 'd.filename COLLATE NOCASE', assessment_date: 'coalesce(d.application_date,d.assessment_date)', created_at: 'd.created_at', modified_at: 'd.modified_at', file_created_at: 'd.file_created_at', assessor_name: 'd.assessor_name', qualification: 'd.qualification' };
    const sort = sortFields[filters.sort] || sortFields.filename;
    const direction = filters.direction === 'desc' ? 'DESC' : 'ASC';
    let from = 'documents d';
    if (query) {
      where.push(`(d.id IN (SELECT rowid FROM documents_fts WHERE documents_fts MATCH ?)
        OR d.id IN (SELECT rowid FROM documents_metadata_fts WHERE documents_metadata_fts MATCH ?))`);
      values.push(toFtsQuery(query),toFtsQuery(query));
    }
    const clause = where.join(' AND ');
    const total = this.db.prepare(`SELECT count(*) AS total FROM ${from} WHERE ${clause}`).get(...values).total;
    const items = this.db.prepare(`SELECT d.* FROM ${from} WHERE ${clause} ORDER BY ${sort} ${direction},d.id LIMIT ? OFFSET ?`).all(...values, pageSize, (page - 1) * pageSize);
    return { items, total, page, pageSize };
  }
  folders() { return this.db.prepare('SELECT * FROM selected_folders ORDER BY path COLLATE NOCASE').all(); }
  roots() { return this.db.prepare('SELECT * FROM selected_roots ORDER BY id DESC').all(); }
  dashboardSummary() {
    const count=sql=>this.db.prepare(sql).get().total;
    const roots=this.roots();
    const lastScan=roots.length?this.db.prepare('SELECT finished_at,discovered,indexed,skipped,errors FROM root_scan_history WHERE root_id=? ORDER BY id DESC LIMIT 1').get(roots[0].id)||null:null;
    return {documents:count('SELECT count(*) AS total FROM documents WHERE available=1'),applicationForms:count("SELECT count(*) AS total FROM documents WHERE available=1 AND workflow_category='Application Form'"),assessmentResults:count("SELECT count(*) AS total FROM documents WHERE available=1 AND coalesce(workflow_category,category) IN ('Assessment Result','Assessment Results')"),qualifications:this.qualifications().length,roots:roots.map(root=>({id:root.id,path:root.path,monitoring_enabled:root.monitoring_enabled,last_scanned_at:root.last_scanned_at})),lastScan};
  }
  rootActivity(limit=20) { return this.db.prepare('SELECT h.*,r.path FROM root_scan_history h LEFT JOIN selected_roots r ON r.id=h.root_id ORDER BY h.id DESC LIMIT ?').all(Math.min(100,Math.max(1,limit))); }
  rootByPath(rootPath) { return this.db.prepare('SELECT * FROM selected_roots WHERE path=?').get(rootPath); }
  addRoot(rootPath) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM selected_roots WHERE path<>?').run(rootPath);
      this.db.prepare('INSERT INTO selected_roots(path) VALUES(?) ON CONFLICT(path) DO NOTHING').run(rootPath);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return this.rootByPath(rootPath);
  }
  updateRoot(id, monitoringEnabled) {
    this.db.prepare('UPDATE selected_roots SET monitoring_enabled=? WHERE id=?').run(Number(Boolean(monitoringEnabled)),id);
    return this.db.prepare('SELECT * FROM selected_roots WHERE id=?').get(id);
  }
  removeRoot(id) { this.db.prepare('DELETE FROM selected_roots WHERE id=?').run(id); }
  upsertRootDocument(doc) {
    const legacyCategory=doc.workflowCategory==='Application Form'?'Assessment Requirements':'Assessment Results';
    this.db.prepare(`INSERT INTO documents
      (filename,original_path,extension,file_size,file_hash,category,workflow_category,qualification,assessment_date,assessment_date_iso,application_date,application_date_iso,date_folder_name,student_name,page_count,assessor_name,detected_assessor_name,extraction_status,review_status,modified_at,file_created_at,created_at,source_kind,source_path,root_id,available,last_seen_scan)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
      ON CONFLICT(original_path) DO UPDATE SET
        filename=excluded.filename,file_size=excluded.file_size,file_hash=excluded.file_hash,
        category=excluded.category,workflow_category=excluded.workflow_category,root_id=excluded.root_id,
        source_path=excluded.source_path,modified_at=excluded.modified_at,file_created_at=excluded.file_created_at,
        qualification=CASE WHEN documents.manual_override=1 AND documents.qualification IS NOT NULL THEN documents.qualification ELSE excluded.qualification END,
        assessment_date=CASE WHEN documents.manual_override=1 THEN documents.assessment_date ELSE excluded.assessment_date END,
        assessment_date_iso=CASE WHEN documents.manual_override=1 THEN documents.assessment_date_iso ELSE excluded.assessment_date_iso END,
        application_date=CASE WHEN documents.manual_override=1 THEN documents.application_date ELSE excluded.application_date END,
        application_date_iso=CASE WHEN documents.manual_override=1 THEN documents.application_date_iso ELSE excluded.application_date_iso END,
        date_folder_name=excluded.date_folder_name,student_name=excluded.student_name,page_count=excluded.page_count,
        assessor_name=CASE WHEN documents.manual_override=1 THEN documents.assessor_name ELSE excluded.assessor_name END,
        detected_assessor_name=excluded.detected_assessor_name,
        extraction_status=CASE WHEN documents.file_hash<>excluded.file_hash THEN excluded.extraction_status ELSE documents.extraction_status END,
        review_status=CASE WHEN documents.manual_override=1 THEN documents.review_status ELSE excluded.review_status END,
        last_seen_scan=excluded.last_seen_scan,available=1`)
      .run(doc.filename,doc.path,doc.extension,doc.size,doc.hash,legacyCategory,doc.workflowCategory,doc.qualification,
        doc.assessmentDate,doc.assessmentDateIso,doc.applicationDate,doc.applicationDateIso,doc.dateFolderName,
        doc.studentName,doc.pageCount,doc.assessorName,doc.assessorName,doc.extractionStatus,doc.reviewStatus,doc.modified,doc.created,
        new Date().toISOString(),'folder',doc.path,doc.rootId,doc.scanToken);
    return this.getByPath.get(doc.path);
  }
  qualifications(category='') {
    const where = category ? 'WHERE coalesce(workflow_category,category)=?' : 'WHERE 1=1';
    return this.db.prepare(`SELECT DISTINCT qualification FROM documents ${where} AND qualification IS NOT NULL AND trim(qualification)<>'' ORDER BY qualification COLLATE NOCASE`)
      .all(...(category ? [category] : [])).map(row=>row.qualification);
  }
  scanActivity(limit = 20) { return this.db.prepare('SELECT h.*,f.path FROM scan_history h LEFT JOIN selected_folders f ON f.id=h.folder_id ORDER BY h.id DESC LIMIT ?').all(Math.min(100,Math.max(1,limit))); }
  folderByPath(folderPath) { return this.db.prepare('SELECT * FROM selected_folders WHERE path=?').get(folderPath); }
  addFolder(folderPath, category) {
    this.db.prepare('INSERT INTO selected_folders(path,category) VALUES(?,?) ON CONFLICT(path) DO UPDATE SET category=excluded.category').run(folderPath, category);
    return this.folderByPath(folderPath);
  }
  updateFolder(id, fields) {
    if (fields.category && !categories.includes(fields.category)) throw new Error('Choose one of the two TDMS categories.');
    const current = this.db.prepare('SELECT * FROM selected_folders WHERE id=?').get(id);
    if (!current) throw new Error('Selected folder was not found.');
    const category = fields.category ?? current.category;
    const monitoring = fields.monitoring_enabled === undefined ? current.monitoring_enabled : Number(Boolean(fields.monitoring_enabled));
    const include = fields.include_subfolders === undefined ? current.include_subfolders : Number(Boolean(fields.include_subfolders));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE selected_folders SET category=?,monitoring_enabled=?,include_subfolders=? WHERE id=?').run(category, monitoring, include, id);
      if (fields.category) this.db.prepare('UPDATE documents SET category=? WHERE folder_id=?').run(category,id);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return this.db.prepare('SELECT * FROM selected_folders WHERE id=?').get(id);
  }
  removeFolder(id) {
    this.db.exec('BEGIN IMMEDIATE');
    try { this.db.prepare('UPDATE documents SET folder_id=NULL WHERE folder_id=?').run(id); this.db.prepare('DELETE FROM selected_folders WHERE id=?').run(id); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  updateMetadata(id, fields) {
    const current = this.get(id); if (!current) throw new Error('Document not found.');
    const date = fields.assessment_date === undefined ? current.assessment_date : fields.assessment_date;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date) && !/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(date)) throw new Error('Enter a valid assessment date.');
    const assessor = fields.assessor_name === undefined ? current.assessor_name : fields.assessor_name;
    const qualification = fields.qualification === undefined ? current.qualification : fields.qualification;
    this.db.prepare(`UPDATE documents SET assessment_date=?,assessor_name=?,qualification=?,review_status='Needs Review',verified_at=NULL,manual_override=1 WHERE id=?`).run(date || null, assessor || null, qualification || null, id);
    this.db.prepare('UPDATE documents SET assessment_date_iso=? WHERE id=?').run(normalizeAssessmentDate(date), id);
    return this.get(id);
  }
  setReviewStatus(id, status) {
    if (!['Verified','Needs Review','Extraction Failed','Unavailable'].includes(status)) throw new Error('Invalid review status.');
    const doc = this.get(id); if (!doc) throw new Error('Document not found.');
    if (status === 'Verified') {
      if (doc.workflow_category === 'Application Form') {
        if (!doc.application_date || !doc.student_name) throw new Error('Confirm the application date and student name before marking this form verified.');
      } else if (!doc.assessment_date || !doc.assessor_name) throw new Error('Confirm an assessment date and assessor name before marking this document verified.');
    }
    const verifiedAt = status === 'Verified' ? new Date().toISOString() : null;
    this.db.prepare('UPDATE documents SET review_status=?,verified_at=? WHERE id=?').run(status, verifiedAt, id);
    return this.get(id);
  }
  deleteIndexRecord(id) {
    const doc = this.get(id); if (!doc) throw new Error('Document not found.');
    if (doc.source_kind === 'upload') {
      // The first version keeps managed originals during index cleanup.
    }
    this.db.prepare('DELETE FROM documents WHERE id=?').run(id);
  }
  deleteUnavailable() { return this.db.prepare('DELETE FROM documents WHERE available=0').run().changes; }
  getSettings() { return Object.fromEntries(this.db.prepare('SELECT key,value FROM app_settings').all().map(row => [row.key, row.value])); }
  setSettings(settings) {
    const insert = this.db.prepare('INSERT INTO app_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    this.db.exec('BEGIN IMMEDIATE'); try { for (const [key, value] of Object.entries(settings)) insert.run(key, String(value)); this.db.exec('COMMIT'); } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  updateExtraction(doc) {
    const configuredThreshold = Number(this.getSettings().ocrConfidence || 85);
    const lowConfidence = Number.isFinite(doc.extractionConfidence) && doc.extractionConfidence < configuredThreshold;
    const status = lowConfidence && doc.extractionStatus === 'complete' ? 'low-confidence' : doc.extractionStatus;
    const failed = String(status).startsWith('error:') || status === 'no-text';
    this.db.prepare(`UPDATE documents SET extracted_text=?,detected_assessment_date=?,detected_assessor_name=?,
      assessment_date=CASE WHEN manual_override=0 THEN ? ELSE assessment_date END,
      assessor_name=CASE WHEN manual_override=0 THEN ? ELSE assessor_name END,
      qualification=CASE WHEN manual_override=0 THEN ? ELSE qualification END,
      assessment_date_iso=CASE WHEN manual_override=0 THEN ? ELSE assessment_date_iso END,
      extraction_confidence=?,extraction_status=?,review_status=?,last_indexed_at=? WHERE id=?`)
      .run(doc.extractedText, doc.assessmentDate, doc.assessorName, doc.assessmentDate,
        doc.assessorName, doc.qualification, normalizeAssessmentDate(doc.assessmentDate),
        Number.isFinite(doc.extractionConfidence) ? doc.extractionConfidence : null,
        status, failed ? 'Extraction Failed' : 'Needs Review', new Date().toISOString(), doc.id);
  }
  updatePathMetadata(id, metadata) {
    if (!metadata.assessmentDate && !metadata.qualification && !metadata.assessorName) return;
    const normalizedDate = normalizeAssessmentDate(metadata.assessmentDate);
    this.db.prepare(`UPDATE documents SET
      detected_assessment_date=coalesce(detected_assessment_date,?),
      detected_assessor_name=coalesce(detected_assessor_name,?),
      assessment_date=CASE WHEN manual_override=0 AND (assessment_date IS NULL OR assessment_date='') THEN coalesce(?,assessment_date) ELSE assessment_date END,
      assessment_date_iso=CASE WHEN manual_override=0 AND assessment_date_iso IS NULL THEN ? ELSE assessment_date_iso END,
      assessor_name=CASE WHEN manual_override=0 AND (assessor_name IS NULL OR assessor_name='') THEN coalesce(?,assessor_name) ELSE assessor_name END,
      qualification=CASE WHEN manual_override=0 AND (qualification IS NULL OR qualification='') THEN coalesce(?,qualification) ELSE qualification END
      WHERE id=?`).run(metadata.assessmentDate??null, metadata.assessorName??null, metadata.assessmentDate??null,
        normalizedDate, metadata.assessorName??null, metadata.qualification??null, id);
  }
  updateCategory(id, category) {
    if (!categories.includes(category)) throw new Error('Choose one of the two PoC categories.');
    this.db.prepare('UPDATE documents SET category=? WHERE id=?').run(category, id);
    return this.get(id);
  }
  search(query) {
    if (!query.trim()) return [];
    return this.db.prepare(`SELECT d.* FROM documents_fts f JOIN documents d ON d.id=f.rowid
      WHERE documents_fts MATCH ? AND d.available=1 LIMIT 100`).all(query.trim());
  }
  insertUpload(doc) {
    this.db.prepare(`INSERT INTO documents(filename,original_path,extension,file_size,file_hash,category,source_kind,source_path,file_created_at,modified_at,created_at,available,extraction_status,review_status)
      VALUES(?,?,?,?,?,?,'upload',?,?,?,?,1,'pending','Needs Review')
      ON CONFLICT(original_path) DO UPDATE SET filename=excluded.filename,file_size=excluded.file_size,file_hash=excluded.file_hash,
      category=excluded.category,source_kind='upload',source_path=excluded.source_path,file_created_at=excluded.file_created_at,
      modified_at=excluded.modified_at,created_at=excluded.created_at,available=1,extraction_status='pending',review_status='Needs Review',
      extracted_text=NULL,assessment_date=NULL,assessor_name=NULL,qualification=NULL,detected_assessment_date=NULL,detected_assessor_name=NULL,verified_at=NULL,manual_override=0`).run(
      doc.filename,doc.path,doc.extension,doc.size,doc.hash,doc.category,doc.sourcePath,doc.created,doc.modified,doc.created);
    return this.db.prepare('SELECT * FROM documents WHERE original_path=?').get(doc.path);
  }
  rebuildSearchIndex() { this.db.exec("INSERT INTO documents_fts(documents_fts) VALUES('rebuild'); INSERT INTO documents_metadata_fts(documents_metadata_fts) VALUES('rebuild')"); }
}

function escapeLike(value) { return String(value).replace(/[\\%_]/g, '\\$&'); }
function toFtsQuery(value) { return value.split(/\s+/).filter(Boolean).map(part => `"${part.replaceAll('"', '""')}"*`).join(' AND '); }

function normalizeAssessmentDate(value) {
  if (!value) return null;
  const iso = String(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const match = String(value).match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (!match) return null;
  let year = Number(match[3]); if (year < 100) year += year < 50 ? 2000 : 1900;
  const day = Number(match[1]), month = Number(match[2]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
}

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  const input = createReadStream(filePath);
  // Stream chunks directly into the hash; no document is buffered in memory.
  for await (const chunk of input) hash.update(chunk);
  return hash.digest('hex');
}

function scanProgress(report, phase, current, total, percent, message) {
  report({ phase, current, total, percent, message });
}

async function countSupportedFiles(root, folder, report) {
  scanProgress(report,'counting',0,0,null,'Counting supported files before scanning…');
  let total=0, visitedDirectories=0;
  const stack=[root];
  while(stack.length){
    const dir=stack.pop(); visitedDirectories++;
    if(visitedDirectories%50===0)scanProgress(report,'counting',0,0,null,`Counting files · ${visitedDirectories} folders checked`);
    let entries;
    try{entries=await fs.readdir(dir,{withFileTypes:true})}catch{continue}
    for(const entry of entries){
      if(entry.isSymbolicLink())continue;
      if(entry.isDirectory()){if(folder?.include_subfolders!==0)stack.push(path.join(dir,entry.name));continue}
      if(entry.isFile()&&supported.has(path.extname(entry.name).toLowerCase()))total++;
    }
  }
  return total;
}

function rootCategoryFromName(name) {
  const normalized=String(name).trim().toLowerCase().replace(/\s+/g,' ');
  if (['application form','application forms'].includes(normalized)) return 'Application Form';
  if (['assessment result','assessment results'].includes(normalized)) return 'Assessment Result';
  return null;
}

function parseRootDateFolder(name) {
  const match=String(name).trim().match(/^(\d{1,2})-(\d{1,2})-(\d{2}|\d{4})$/);
  if(!match)return null;
  const first=Number(match[1]),second=Number(match[2]);
  let year=Number(match[3]); if(match[3].length===2)year+=2000;
  // Four-digit folder dates use the user-facing DD-MM-YYYY format. Keep
  // two-digit legacy names such as 5-13-26 readable as M-D-YY.
  const day=match[3].length===4?first:first>12?first:second;
  const month=match[3].length===4?second:first>12?second:first;
  const date=new Date(Date.UTC(year,month-1,day));
  if(date.getUTCFullYear()!==year||date.getUTCMonth()!==month-1||date.getUTCDate()!==day)return null;
  return { year,month,day,iso:`${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`,folderName:String(name) };
}

function rootDocumentMetadata(rootPath,categoryPath,filePath,workflowCategory) {
  const categoryRelative=path.relative(categoryPath,path.dirname(filePath));
  const directorySegments=categoryRelative==='.'?[]:categoryRelative.split(path.sep).filter(Boolean);
  const dateFolder=[...directorySegments].reverse().map(parseRootDateFolder).find(Boolean)||null;
  const qualification=directorySegments.find(segment=>!parseRootDateFolder(segment))||null;
  return {
    workflowCategory, qualification, dateFolderName:dateFolder?.folderName||null,
    assessmentDate:workflowCategory==='Assessment Result'?dateFolder?.iso||null:null,
    assessmentDateIso:workflowCategory==='Assessment Result'?dateFolder?.iso||null:null,
    applicationDate:workflowCategory==='Application Form'?dateFolder?.iso||null:null,
    applicationDateIso:workflowCategory==='Application Form'?dateFolder?.iso||null:null,
    studentName:workflowCategory==='Application Form'?path.basename(filePath,path.extname(filePath)):null,
    assessorName:workflowCategory==='Assessment Result'?path.basename(filePath,path.extname(filePath)).trim().split(/[\s_-]+/).filter(Boolean)[0]||null:null
  };
}

async function discoverRoot(rootPath,report=()=>{}) {
  const resolved=path.resolve(rootPath);
  const rootStat=await fs.stat(resolved);
  if(!rootStat.isDirectory())return {valid:false,path:resolved,categories:[],qualifications:[],dateFolders:[],supportedFiles:0,warnings:[],message:'Select a folder, not a file.'};
  const rootEntries=await fs.readdir(resolved,{withFileTypes:true});
  const categoryRoots=rootEntries.filter(entry=>entry.isDirectory()).map(entry=>({name:entry.name,category:rootCategoryFromName(entry.name),path:path.join(resolved,entry.name)})).filter(item=>item.category);
  const categoriesFound=[]; const qualifications=new Map(); const dateFolders=new Map();
  let supportedFiles=0,visitedDirectories=0; const errors=[];
  for(const categoryRoot of categoryRoots){
    const categorySummary={category:categoryRoot.category,name:categoryRoot.name,path:categoryRoot.path,files:0,qualifications:[]};
    const stack=[{path:categoryRoot.path,segments:[]}];
    while(stack.length){
      const current=stack.pop();
      visitedDirectories++;
      if(visitedDirectories===1||visitedDirectories%50===0)scanProgress(report,'counting',supportedFiles,0,null,`Discovering folders · ${visitedDirectories} checked · ${supportedFiles} files found`);
      let entries;
      try{entries=await fs.readdir(current.path,{withFileTypes:true})}catch(error){if(errors.length<100)errors.push({path:current.path,message:error.message});continue}
      for(const entry of entries){
        const full=path.join(current.path,entry.name);
        if(entry.isSymbolicLink())continue;
        if(entry.isDirectory()){
          const segments=[...current.segments,entry.name];
          for(const segment of segments){const parsed=parseRootDateFolder(segment);if(parsed){const key=`${categoryRoot.category}:${parsed.iso}`;dateFolders.set(key,{category:categoryRoot.category,name:parsed.folderName,date:parsed.iso})}}
          stack.push({path:full,segments});continue;
        }
        if(!entry.isFile()||!supported.has(path.extname(entry.name).toLowerCase()))continue;
        supportedFiles++;categorySummary.files++;
        const qualification=current.segments.find(segment=>!parseRootDateFolder(segment))||null;
        if(qualification){const key=`${categoryRoot.category}:${qualification}`;const found=qualifications.get(key)||{category:categoryRoot.category,name:qualification,files:0};found.files++;qualifications.set(key,found)}
      }
    }
    categorySummary.qualifications=[...qualifications.values()].filter(item=>item.category===categoryRoot.category).map(item=>item.name);
    categoriesFound.push(categorySummary);
  }
  const missing=['Application Form','Assessment Result'].filter(category=>!categoriesFound.some(item=>item.category===category));
  const warnings=[];
  if(missing.length)warnings.push(`Missing category folder: ${missing.join(' and ')}. TDMS will scan the category that is available.`);
  if(errors.length)warnings.push(`${errors.length} folder(s) could not be inspected.`);
  return {valid:categoriesFound.length>0,path:resolved,categories:categoriesFound,qualifications:[...qualifications.values()],dateFolders:[...dateFolders.values()],supportedFiles,warnings,errors,message:categoriesFound.length?'':'This folder does not contain an Application Form or Assessment Result folder.'};
}

async function scanRoot(rootPath, reportProgress=()=>{}) {
  const root=database.rootByPath(path.resolve(rootPath));
  if(!root)throw new Error('Select and save a valid TESDA ASSESSMENT root folder before scanning.');
  scanProgress(reportProgress,'counting',0,0,null,'Discovering categories, qualifications, dates, and supported files');
  const discovery=await discoverRoot(root.path,reportProgress);
  if(!discovery.valid)throw new Error(discovery.message||'The selected root folder is invalid.');
  const startedAt=new Date().toISOString(),scanToken=crypto.randomUUID();
  const changedFiles=[],errors=[...discovery.errors],seen=new Set(),newByHash=new Map();
  const total=discovery.supportedFiles;let current=0,indexed=0,skipped=0,newCount=0,changed=0,unchanged=0;
  scanProgress(reportProgress,'counting',0,total,null,`Discovered ${total} supported files in ${discovery.categories.length} category folder(s)`);
  const stack=[];
  for(const category of discovery.categories)stack.push({path:category.path,category,segments:[]});
  while(stack.length){
    const dir=stack.pop();let entries;
    try{entries=await fs.readdir(dir.path,{withFileTypes:true})}catch(error){errors.push({path:dir.path,message:error.message});continue}
    for(const entry of entries){
      const filePath=path.join(dir.path,entry.name);
      if(entry.isSymbolicLink())continue;
      if(entry.isDirectory()){stack.push({path:filePath,category:dir.category,segments:[...dir.segments,entry.name]});continue}
      if(!entry.isFile())continue;
      const extension=path.extname(entry.name).toLowerCase();
      if(!supported.has(extension)){skipped++;continue}
      current++;
      try{
        const stat=await fs.stat(filePath),hash=await hashFile(filePath),previous=database.getByPath.get(filePath);
        const status=!previous?'new':previous.file_hash===hash?'unchanged':'changed';
        let pageCount=null;
        if(['.tif','.tiff'].includes(extension)){
          if(status==='unchanged'&&Number.isInteger(previous.page_count))pageCount=previous.page_count;
          else try{const metadata=await require('sharp')(filePath,{page:0,limitInputPixels:100_000_000}).metadata();pageCount=metadata.pages||1}
          catch(error){errors.push({path:filePath,message:`TIFF page count unavailable: ${error.message}`})}
        }
        const metadata=rootDocumentMetadata(root.path,dir.category.path,filePath,dir.category.category);
        const oldCompatibilityCategory=metadata.workflowCategory==='Application Form'?'Assessment Requirements':'Assessment Results';
        const document=database.upsertRootDocument({filename:entry.name,path:filePath,extension,size:stat.size,hash,
          ...metadata,pageCount,modified:stat.mtime.toISOString(),created:stat.birthtime?.toISOString?.()||null,
          extractionStatus:extension==='.tif'||extension==='.tiff'?'not-required':'pending',
          reviewStatus:extension==='.tif'||extension==='.tiff'?'Not Required':'Needs Review',rootId:root.id,scanToken});
        void oldCompatibilityCategory;
        seen.add(filePath);indexed++;
        if(status==='new'){newCount++;const candidates=newByHash.get(hash)||[];candidates.push(document);newByHash.set(hash,candidates)}else if(status==='changed')changed++;else unchanged++;
        if(status!=='unchanged'&&!['.tif','.tiff'].includes(extension))changedFiles.push({filename:entry.name,path:filePath,extension,size:stat.size,modified:stat.mtime.toISOString(),created:stat.birthtime?.toISOString?.(),hash,parent:path.dirname(filePath),status});
        if(!document)throw new Error('Indexed document could not be read back from SQLite.');
      }catch(error){if(errors.length<100)errors.push({path:filePath,message:error.message});skipped++}
      if(current===total||current===1||current%Math.max(1,Math.ceil(total/90))===0){
        const percent=total?Math.min(90,Math.floor(current/total*90)):90;
        scanProgress(reportProgress,'scanning',current,total,percent,`Indexing ${current} of ${total} · ${indexed} saved · ${skipped} skipped · ${errors.length} errors`);
      }
    }
  }
  const missing=database.db.prepare('SELECT * FROM documents WHERE root_id=? AND available=1 AND (last_seen_scan IS NULL OR last_seen_scan<>?)').all(root.id,scanToken);
  let missingCount=0,moved=0;
  for(const doc of missing){const relative=path.relative(root.path,doc.original_path);if(relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative))continue;if(seen.has(doc.original_path))continue;
    const replacement=newByHash.get(doc.file_hash)?.shift();
    if(replacement){
      database.deleteIndexRecord(replacement.id);
      database.db.prepare(`UPDATE documents SET filename=?,original_path=?,extension=?,file_size=?,file_hash=?,category=?,workflow_category=?,qualification=CASE WHEN manual_override=1 THEN qualification ELSE ? END,assessment_date=CASE WHEN manual_override=1 THEN assessment_date ELSE ? END,assessment_date_iso=CASE WHEN manual_override=1 THEN assessment_date_iso ELSE ? END,application_date=CASE WHEN manual_override=1 THEN application_date ELSE ? END,application_date_iso=CASE WHEN manual_override=1 THEN application_date_iso ELSE ? END,date_folder_name=?,student_name=?,page_count=?,assessor_name=CASE WHEN manual_override=1 THEN assessor_name ELSE ? END,detected_assessor_name=?,modified_at=?,file_created_at=?,source_path=?,last_seen_scan=?,available=1 WHERE id=?`)
        .run(replacement.filename,replacement.original_path,replacement.extension,replacement.file_size,replacement.file_hash,replacement.category,replacement.workflow_category,replacement.qualification,replacement.assessment_date,replacement.assessment_date_iso,replacement.application_date,replacement.application_date_iso,replacement.date_folder_name,replacement.student_name,replacement.page_count,replacement.assessor_name,replacement.assessor_name,replacement.modified_at,replacement.file_created_at,replacement.source_path,scanToken,doc.id);
      newCount=Math.max(0,newCount-1);moved++;
    }else{database.markUnavailable(doc.id);missingCount++}
  }
  const finishedAt=new Date().toISOString();
  database.db.prepare('UPDATE selected_roots SET last_scanned_at=? WHERE id=?').run(finishedAt,root.id);
  database.db.prepare('INSERT INTO root_scan_history(root_id,started_at,finished_at,discovered,indexed,skipped,errors) VALUES(?,?,?,?,?,?,?)')
    .run(root.id,startedAt,finishedAt,total,indexed,skipped,errors.length);
  const result={files:changedFiles,unsupported:[],errors,discovery,summary:{scanned:current,discovered:total,indexed,skipped,errors:errors.length,new:newCount,changed,unchanged,missing:missingCount,moved}};
  if(changedFiles.length){
    const processed=await processChangedFiles(result,reportProgress);
    result.summary.processed=processed;
  }
  scanProgress(reportProgress,'complete',total,total,100,`Scan complete · ${indexed} indexed · ${skipped} skipped · ${errors.length} errors · ${missingCount} unavailable`);
  return result;
}

async function scanFolder(root, reportProgress = () => {}) {
  const changedFiles = [], unsupported = [], errors = [];
  const scanToken = crypto.randomUUID();
  const folder = database.folderByPath(path.resolve(root));
  // Unregistered roots are used only by the isolated smoke fixture. Normal
  // selected-folder scans use the database token and do not retain every path.
  const legacySeen = folder ? null : new Set();
  let scanned = 0, unsupportedCount = 0, errorCount = 0, added = 0, changed = 0, unchanged = 0;
  const startedAt = new Date().toISOString();
  const totalFiles=await countSupportedFiles(root,folder,reportProgress);
  let completedFiles=0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch (error) { errorCount++; if (errors.length < 100) errors.push({ path: dir, message: error.message }); continue; }
    for (const entry of entries) {
      const absolutePath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (folder?.include_subfolders !== 0) stack.push(absolutePath); continue; }
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLowerCase();
      if (!supported.has(extension)) { unsupportedCount++; if (unsupported.length < 100) unsupported.push({ filename: entry.name, path: absolutePath }); continue; }
      completedFiles++;
      try {
        const stat = await fs.stat(absolutePath);
        const fingerprint = await hashFile(absolutePath);
        const previous = database.getByPath.get(absolutePath);
        const status = !previous ? 'new' : previous.file_hash === fingerprint ? 'unchanged' : 'changed';
        scanned++;
        if (status === 'new') added++; else if (status === 'changed') changed++; else unchanged++;
        database.upsert.run(entry.name, absolutePath, extension, stat.size, fingerprint, stat.mtime.toISOString(),
          stat.birthtime?.toISOString?.() || null, new Date().toISOString(), folder?.category ?? null,
          folder?.id ?? null, 'folder', absolutePath, scanToken);
        const indexedDocument = database.getByPath.get(absolutePath);
        database.updatePathMetadata(indexedDocument.id, extractPathMetadata(absolutePath));
        legacySeen?.add(absolutePath);
        if (status !== 'unchanged') changedFiles.push({ filename: entry.name, path: absolutePath, extension, size: stat.size,
          modified: stat.mtime.toISOString(), created: stat.birthtime?.toISOString?.() || null, hash:fingerprint, parent: path.dirname(absolutePath), status });
      } catch (error) { errorCount++; if (errors.length < 100) errors.push({ path: absolutePath, message: error.message }); }
      const tick=Math.max(1,Math.ceil(totalFiles/90));
      if(completedFiles===totalFiles||completedFiles%tick===0){
        const percent=totalFiles?Math.min(90,Math.floor(completedFiles/totalFiles*90)):90;
        scanProgress(reportProgress,'scanning',completedFiles,totalFiles,percent,`Scanning files · ${completedFiles} of ${totalFiles}`);
      }
    }
  }
  if(totalFiles===0)scanProgress(reportProgress,'scanning',0,0,90,'No supported files found · finishing scan');
  const newlyFoundByHash = new Map();
  for (const file of changedFiles) if (file.status === 'new') {
    const entries = newlyFoundByHash.get(file.hash) || []; entries.push(file); newlyFoundByHash.set(file.hash, entries);
  }
  const prior = folder
    ? database.db.prepare('SELECT id,original_path,file_hash FROM documents WHERE folder_id=? AND available=1 AND (last_seen_scan IS NULL OR last_seen_scan<>?)').all(folder.id, scanToken)
    : database.db.prepare("SELECT id,original_path,file_hash FROM documents WHERE available=1 AND source_kind='folder'").all();
  let missing = 0, moved = 0;
  for (const item of prior) {
    const relative = path.relative(root, item.original_path);
    if (folder && folder.include_subfolders === 0 && relative.includes(path.sep)) continue;
    if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && (folder || !legacySeen.has(item.original_path))) {
      const existing = folder ? item : database.getByPath.get(item.original_path);
      const candidates = existing ? newlyFoundByHash.get(existing.file_hash) : null;
      const replacement = candidates?.shift();
      if (existing && replacement) {
        const inserted = database.getByPath.get(replacement.path);
        if (inserted && inserted.id !== existing.id) database.db.prepare('DELETE FROM documents WHERE id=?').run(inserted.id);
        database.db.prepare(`UPDATE documents SET filename=?,original_path=?,file_size=?,modified_at=?,file_created_at=?,
          folder_id=?,category=coalesce(?,category),source_path=?,available=1 WHERE id=?`)
          .run(replacement.filename,replacement.path,replacement.size,replacement.modified,replacement.created,folder?.id??existing.folder_id,folder?.category??null,replacement.path,existing.id);
        replacement.status='moved'; moved++;
      } else {
        database.markMissing.run(item.original_path);
        database.db.prepare("UPDATE documents SET review_status='Unavailable' WHERE original_path=?").run(item.original_path);
        missing++;
      }
    }
  }
  const summary = { scanned, unsupported: unsupportedCount, errors: errorCount, new: added, changed,
    unchanged, missing, moved };
  if (folder) {
    const finishedAt = new Date().toISOString();
    database.db.prepare('UPDATE selected_folders SET last_scanned_at=? WHERE id=?').run(finishedAt, folder.id);
    database.db.prepare('INSERT INTO scan_history(folder_id,started_at,finished_at,scanned,added,changed,missing,errors) VALUES(?,?,?,?,?,?,?,?)')
      .run(folder.id, startedAt, finishedAt, summary.scanned, summary.new, summary.changed, summary.missing, summary.errors);
  }
  return { files: changedFiles, unsupported, errors, summary };
}

async function processDocumentRecord(id, { manual = false } = {}) {
  if (!Number.isInteger(id) || id < 1) throw new Error('Invalid document id.');
  let doc = database.get(id);
  if (!doc) throw new Error('Document not found.');
  if (!doc.available || !(await fileExists(doc.original_path))) { database.markUnavailable(id); throw new Error('Original file is unavailable.'); }
  if (doc.extraction_status === 'complete' && doc.file_hash && doc.review_status !== 'Extraction Failed') return doc;
  try {
    const result = await extractDocument(doc.original_path, doc.extension, {
      // Results PDFs may be scanned; Requirements PDFs are OCR'd only on request.
      ocrScannedPdf: doc.extension === '.pdf' && (manual || doc.category === categories[1])
    });
    const metadata = mergePathMetadata(extractMetadata(result.text), doc.source_path || doc.original_path);
    database.updateExtraction({ id, extractedText: result.text, ...metadata,
      extractionConfidence: result.confidence, extractionStatus: result.text.trim() ? 'complete' : result.status, reviewStatus: 'Needs Review' });
  } catch (error) {
    const metadata = mergePathMetadata({ assessmentDate: null, assessorName: null, qualification: null }, doc.source_path || doc.original_path);
    database.updateExtraction({ id, extractedText: '', ...metadata,
      extractionStatus: `error: ${error.message}`, reviewStatus: 'Extraction Failed' });
  }
  return database.get(id);
}

async function processChangedFiles(result, report = () => {}) {
  const pending=result.files.filter(file=>{
    if(!['new','changed'].includes(file.status))return false;
    const image=['.tif','.tiff','.jpg','.jpeg','.png'].includes(file.extension);
    return !image||database.getByPath.get(file.path)?.category===categories[1];
  });
  let processed = 0;
  if(!pending.length){scanProgress(report,'indexing',0,0,100,'Scan complete · no changed documents need text extraction');return processed}
  for (let index=0;index<pending.length;index++) {
    const file=pending[index];
    const doc = database.getByPath.get(file.path);
    if (!doc) continue;
    const percent=90+Math.floor((index+1)/pending.length*10);
    scanProgress(report,'indexing',index+1,pending.length,percent,`Indexing changed documents · ${index+1} of ${pending.length}: ${doc.filename}`);
    await processDocumentRecord(doc.id).catch(() => {});
    processed++;
  }
  return processed;
}

function registerIpc() {
  const assertTrusted = event => {
    let trusted = false;
    try {
      const url = new URL(event.senderFrame?.url || '');
      if (app.isPackaged) trusted = isFrontendFileUrl(url);
      else trusted = (url.protocol === 'http:' && url.hostname === 'localhost' && url.port === '4200')
        || isFrontendFileUrl(url);
    } catch { /* invalid renderer URL */ }
    if (!trusted || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted renderer.');
  };
  ipcMain.handle('tdms:choose-folder', async event => {
    assertTrusted(event);
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    if (result.canceled) return null;
    pickedFolders.add(path.resolve(result.filePaths[0]));
    return result.filePaths[0];
  });
  ipcMain.handle('tdms:discover-root', async (event, rootPath) => {
    assertTrusted(event);
    const resolved=typeof rootPath==='string'?path.resolve(rootPath):'';
    if(!resolved||(!pickedFolders.has(resolved)&&!database.rootByPath(resolved)))throw new Error('Choose the root with the native folder picker first.');
    return discoverRoot(resolved);
  });
  ipcMain.handle('tdms:add-root', async (event, rootPath) => {
    assertTrusted(event);assertPickedFolder(rootPath);
    const discovery=await discoverRoot(rootPath);
    if(!discovery.valid)throw new Error(discovery.message||'The selected folder is not a valid TESDA ASSESSMENT root.');
    for(const existing of database.roots())folderMonitor?.removeRoot(existing.id);
    const root=database.addRoot(path.resolve(rootPath));pickedFolders.delete(path.resolve(rootPath));
    if(folderMonitor&&database.getSettings().monitoring!=='false')folderMonitor.watchRoot(root);
    return {root,discovery};
  });
  ipcMain.handle('tdms:list-roots',event=>{assertTrusted(event);return database.roots()});
  ipcMain.handle('tdms:root-scan-history',event=>{assertTrusted(event);return database.rootActivity(20)});
  ipcMain.handle('tdms:list-qualifications',(event,category='')=>{assertTrusted(event);if(category&&!['Application Form','Assessment Result'].includes(category))throw new Error('Invalid category.');return database.qualifications(category)});
  ipcMain.handle('tdms:update-root-monitoring',(event,id,enabled)=>{assertTrusted(event);if(!Number.isInteger(id)||typeof enabled!=='boolean')throw new Error('Invalid root monitoring setting.');const root=database.updateRoot(id,enabled);if(!root)throw new Error('Selected root was not found.');folderMonitor?.removeRoot(id);if(folderMonitor&&enabled&&database.getSettings().monitoring!=='false')folderMonitor.watchRoot(root);return root});
  ipcMain.handle('tdms:remove-root',(event,id)=>{assertTrusted(event);if(!Number.isInteger(id))throw new Error('Invalid root id.');folderMonitor?.removeRoot(id);database.removeRoot(id);return {removed:true}});
  ipcMain.handle('tdms:scan-root',async(event,rootPath)=>{assertTrusted(event);const resolved=typeof rootPath==='string'?path.resolve(rootPath):'';const root=resolved&&database.rootByPath(resolved);if(!root)throw new Error('Select a valid root folder before scanning.');const key=`root:${root.id}`;if(monitoringScans.has(key))throw new Error('This root is already being scanned.');monitoringScans.add(key);try{return await scanRoot(resolved,progress=>event.sender.send('tdms:progress',progress))}finally{monitoringScans.delete(key)}});
  ipcMain.handle('tdms:choose-upload-files', async event => {
    assertTrusted(event);
    const result = await dialog.showOpenDialog({ properties: ['openFile','multiSelections'], filters: [{ name: 'Assessment documents', extensions: ['pdf','docx','tif','tiff','jpg','jpeg','png'] }] });
    if (result.canceled) return [];
    for (const filePath of result.filePaths) selectedUploadPaths.add(path.resolve(filePath));
    return result.filePaths;
  });
  ipcMain.handle('tdms:add-folder', (event, folderPath, category) => {
    assertTrusted(event); assertPickedFolder(folderPath);
    if (!categories.includes(category)) throw new Error('Choose one of the two TDMS categories.');
    const folder = database.addFolder(path.resolve(folderPath), category);
    pickedFolders.delete(path.resolve(folderPath));
    selectedFolders.add(path.resolve(folder.path));
    if (folderMonitor && database.getSettings().monitoring !== 'false') folderMonitor.watchFolder(folder);
    return folder;
  });
  ipcMain.handle('tdms:list-folders', event => { assertTrusted(event); return database.folders(); });
  ipcMain.handle('tdms:dashboard-summary',event=>{assertTrusted(event);return database.dashboardSummary()});
  ipcMain.handle('tdms:scan-history', event => { assertTrusted(event); return database.scanActivity(20); });
  ipcMain.handle('tdms:update-folder', (event, id, fields) => {
    assertTrusted(event); if (!Number.isInteger(id) || !fields || typeof fields !== 'object') throw new Error('Invalid folder settings.');
    const folder = database.updateFolder(id, fields);
    if (folderMonitor) { folderMonitor.removeFolder(id); if (database.getSettings().monitoring !== 'false') folderMonitor.watchFolder(folder); }
    return folder;
  });
  ipcMain.handle('tdms:remove-folder', (event, id) => {
    assertTrusted(event); if (!Number.isInteger(id)) throw new Error('Invalid folder id.');
    const folder=database.folders().find(item=>item.id===id); if(folder)selectedFolders.delete(path.resolve(folder.path)); folderMonitor?.removeFolder(id);
    database.removeFolder(id); return { removed: true };
  });
  ipcMain.handle('tdms:scan', async (event, folder) => {
    assertTrusted(event); assertSelectedFolder(folder);
    const report = progress => event.sender.send('tdms:progress', progress);
    try {
      const result = await scanFolder(path.resolve(folder), report);
      const processed = await processChangedFiles(result, report);
      report({phase:'complete',current:1,total:1,percent:100,message:`Scan complete · ${result.summary.scanned} files checked; ${processed} changed documents processed`});
      return result;
    } catch (error) {
      report({phase:'failed',current:0,total:0,percent:null,message:`Scan failed · ${error.message}`});
      throw error;
    }
  });
  ipcMain.handle('tdms:list', (event, filters = {}) => { assertTrusted(event); validateFilters(filters); return database.query(filters); });
  ipcMain.handle('tdms:get-document', async (event, id) => { assertTrusted(event); if (!Number.isInteger(id)) throw new Error('Invalid document id.'); const doc=database.get(id); if(doc?.available && !(await fileExists(doc.original_path)))return database.markUnavailable(id); return doc||null; });
  ipcMain.handle('tdms:process', async (event, id) => {
    assertTrusted(event);
    return processDocumentRecord(id, { manual: true });
  });
  ipcMain.handle('tdms:set-category', (event, id, category) => { assertTrusted(event); return database.updateCategory(id, category); });
  ipcMain.handle('tdms:update-metadata', (event, id, fields) => {
    assertTrusted(event); if (!Number.isInteger(id) || !fields || typeof fields !== 'object') throw new Error('Invalid metadata update.');
    return database.updateMetadata(id, fields);
  });
  ipcMain.handle('tdms:set-review-status', (event, id, status) => {
    assertTrusted(event); if (!Number.isInteger(id)) throw new Error('Invalid document id.'); return database.setReviewStatus(id, status);
  });
  ipcMain.handle('tdms:search', (event, query, filters = {}) => {
    assertTrusted(event); if (typeof query !== 'string') throw new Error('Search text must be a string.'); validateFilters(filters);
    return database.query({ ...filters, query });
  });
  ipcMain.handle('tdms:upload-files', async (event, paths, category, decisions = {}) => {
    assertTrusted(event);
    if (!Array.isArray(paths) || paths.some(item => typeof item !== 'string' || !selectedUploadPaths.has(path.resolve(item)))) throw new Error('Choose files using the native file picker first.');
    const result = await uploadFiles(paths, category, decisions, message => event.sender.send('tdms:progress', message));
    for (const item of result) if (!item.conflict) selectedUploadPaths.delete(path.resolve(item.path));
    return result;
  });
  ipcMain.handle('tdms:open-document', async (event, id) => {
    assertTrusted(event); const doc = database.get(id); if (!doc) throw new Error('Document was not found.'); if (!doc.available || !(await fileExists(doc.original_path))) { database.markUnavailable(id); throw new Error('Original file is unavailable.'); }
    const error = await shell.openPath(doc.original_path); if (error) throw new Error(error); return { opened: true };
  });
  ipcMain.handle('tdms:preview-document', async (event, id, page=0) => {
    assertTrusted(event);if(!Number.isInteger(id)||id<1||!Number.isInteger(page)||page<0)throw new Error('Invalid document preview request.');
    const doc = database.get(id); if (!doc) return null; if (!doc.available || !(await fileExists(doc.original_path))) { database.markUnavailable(id); return null; }
    return previewFile(doc.original_path, doc.extension, page);
  });
  ipcMain.handle('tdms:print-document', async (event, id) => {
    assertTrusted(event); const doc = database.get(id); if (!doc) throw new Error('Document was not found.'); if (!doc.available || !(await fileExists(doc.original_path))) { database.markUnavailable(id); throw new Error('Original file is unavailable.'); }
    if (doc.extension === '.pdf' || mimeFor(doc.extension)?.startsWith('image/')) {
      const printWindow = new BrowserWindow({ show:false, webPreferences:{ contextIsolation:true,nodeIntegration:false,sandbox:true } });
      try {
        await printWindow.loadFile(doc.original_path);
        const printed = await new Promise(resolve => printWindow.webContents.print({ silent:false }, (success, failureReason) => resolve({success,failureReason})));
        if (!printed.success) throw new Error(printed.failureReason || 'Print dialog could not be opened.');
        return { printed:true, message:'Print dialog opened for the original document.' };
      } finally { if (!printWindow.isDestroyed()) printWindow.close(); }
    }
    const error = await shell.openPath(doc.original_path); if (error) throw new Error(error);
    return { printed: false, message: 'Opened in the associated Windows application. Use its Print command to print this original file.' };
  });
  ipcMain.handle('tdms:remove-document', (event, id) => {
    assertTrusted(event); if (!Number.isInteger(id)) throw new Error('Invalid document id.'); database.deleteIndexRecord(id); return { removed: true };
  });
  ipcMain.handle('tdms:cleanup-unavailable', event => { assertTrusted(event); return { removed: database.deleteUnavailable() }; });
  ipcMain.handle('tdms:get-settings', event => { assertTrusted(event); return database.getSettings(); });
  ipcMain.handle('tdms:set-settings', (event, settings) => {
    assertTrusted(event); if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid settings.');
    const allowed = new Set(['ocrConfidence','applicationOcr','monitoring']);
    if (Object.keys(settings).some(key => !allowed.has(key))) throw new Error('Unsupported setting.');
    if (settings.ocrConfidence !== undefined && !['75','85','90'].includes(String(settings.ocrConfidence))) throw new Error('Invalid OCR threshold.');
    if (settings.applicationOcr !== undefined && !['manual','always'].includes(String(settings.applicationOcr))) throw new Error('Invalid application form OCR setting.');
    if (settings.monitoring !== undefined && !['true','false'].includes(String(settings.monitoring))) throw new Error('Invalid monitoring setting.');
    database.setSettings(settings);
    if (folderMonitor) {
      folderMonitor.stop();
      if (settings.monitoring !== 'false') {
        for (const folder of database.folders()) folderMonitor.watchFolder(folder);
        for (const root of database.roots()) folderMonitor.watchRoot(root);
        folderMonitor.startReconciliation();
      }
    }
    return { saved: true };
  });
  ipcMain.handle('tdms:backup-database', async event => {
    assertTrusted(event); const result = await dialog.showSaveDialog({ defaultPath: 'tdms-backup.sqlite', filters: [{ name: 'SQLite database', extensions: ['sqlite','db'] }] });
    if (result.canceled || !result.filePath) return { path: null };
    database.db.exec('PRAGMA wal_checkpoint(FULL)'); await fs.copyFile(databasePath, result.filePath);
    const backup = new DatabaseSync(result.filePath, { readOnly:true });
    try {
      const check = backup.prepare('PRAGMA integrity_check').get();
      if (check.integrity_check !== 'ok') throw new Error('Database backup did not pass SQLite integrity validation.');
    } finally { backup.close(); }
    return { path: result.filePath };
  });
  ipcMain.handle('tdms:restore-database', async event => {
    assertTrusted(event); const result = await dialog.showOpenDialog({ properties:['openFile'],filters:[{name:'SQLite database',extensions:['sqlite','db']}] });
    if (result.canceled || !result.filePaths[0]) return { restored:false };
    await restoreDatabase(result.filePaths[0]); return { restored:true };
  });
  ipcMain.handle('tdms:rebuild-index', event => { assertTrusted(event); database.rebuildSearchIndex(); return { rebuilt: true }; });
  ipcMain.handle('tdms:hashes', async (event, folder) => {
    assertTrusted(event);
    assertSelectedFolder(folder);
    const rows = database.all().filter(d => { const rel = path.relative(folder, d.original_path); return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); });
    const results = await Promise.all(rows.map(async d => {
      try { return { path: d.original_path, before: d.file_hash, after: await hashFile(d.original_path), error: null }; }
      catch (error) { return { path: d.original_path, before: d.file_hash, after: null, error: error.message }; }
    }));
    return { filesScanned: results.length, filesRead: results.filter(r => r.after).length,
      errors: results.filter(r => r.error), changed: results.filter(r => r.after && r.before !== r.after) };
  });
}

function assertSelectedFolder(folder) {
  const resolved = typeof folder === 'string' ? path.resolve(folder) : '';
  if (!resolved || !database.folderByPath(resolved)) {
    throw new Error('Select this folder using the native folder picker first.');
  }
}
function assertPickedFolder(folder) {
  const resolved=typeof folder==='string'?path.resolve(folder):'';
  if(!resolved||!pickedFolders.has(resolved))throw new Error('Choose this folder using the native folder picker first.');
}

function validateFilters(filters) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new Error('Invalid document filters.');
  if (filters.category && ![...categories,'Application Form','Assessment Result'].includes(filters.category)) throw new Error('Invalid document category.');
  if (filters.folderId !== undefined && filters.folderId !== '' && !Number.isInteger(Number(filters.folderId))) throw new Error('Invalid folder filter.');
}

async function fileExists(filePath) { try { await fs.access(filePath); return true; } catch { return false; } }
function mimeFor(extension) { return ({ '.pdf':'application/pdf','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.tif':'image/tiff','.tiff':'image/tiff' })[String(extension).toLowerCase()] || null; }

async function previewFile(filePath, extension, page=0) {
  const ext=String(extension).toLowerCase();
  const mimeType=mimeFor(ext)||(ext==='.docx'?'text/html':null);
  if(!mimeType)return null;
  const stat=await fs.stat(filePath);
  if(ext==='.tif'||ext==='.tiff'){
    const sharp=require('sharp');
    const metadata=await sharp(filePath,{page:0,limitInputPixels:40_000_000}).metadata();
    const pageCount=metadata.pages||1;
    if(!Number.isInteger(page)||page<0||page>=pageCount)throw new Error(`TIFF page must be between 1 and ${pageCount}.`);
    const image=await sharp(filePath,{page,limitInputPixels:40_000_000}).rotate()
      .resize({width:2200,height:2200,fit:'inside',withoutEnlargement:true}).jpeg({quality:84}).toBuffer();
    return {mimeType:'image/jpeg',data:image.toString('base64'),pageCount,pageIndex:page};
  }
  if(stat.size>25*1024*1024)return null;
  if(ext==='.docx'){
    const result=await require('mammoth').convertToHtml({path:filePath});
    return {mimeType,data:Buffer.from(result.value).toString('base64')};
  }
  return {mimeType,data:(await fs.readFile(filePath)).toString('base64'),pageCount:1,pageIndex:0};
}

async function uploadFiles(paths, category, decisions = {}, reportProgress = () => {}) {
  if (!categories.includes(category)) throw new Error('Choose one of the two TDMS categories.');
  if (!Array.isArray(paths) || paths.length > 100 || paths.some(item => typeof item !== 'string')) throw new Error('Select up to 100 local document files.');
  const destination = path.join(path.dirname(databasePath), 'documents', category === categories[0] ? 'assessment-requirements' : 'assessment-results');
  await fs.mkdir(destination, { recursive: true });
  const results = [];
  for (let index = 0; index < paths.length; index++) {
    const sourcePath = path.resolve(paths[index]);
    reportProgress(`Checking ${index + 1} of ${paths.length}: ${path.basename(sourcePath)}`);
    try {
      const extension = path.extname(sourcePath).toLowerCase();
      if (!supported.has(extension)) throw new Error(`Unsupported file type: ${extension || 'unknown'}.`);
      const stat = await fs.stat(sourcePath); if (!stat.isFile()) throw new Error('Selected path is not a file.');
      const hash = await hashFile(sourcePath);
      const sameHash = database.db.prepare('SELECT * FROM documents WHERE file_hash=? AND available=1 ORDER BY id LIMIT 1').get(hash);
      const target = path.join(destination, path.basename(sourcePath));
      const samePath = database.db.prepare('SELECT * FROM documents WHERE original_path=?').get(target);
      const conflict = sameHash || samePath || (await fileExists(target) ? { original_path:target, source_kind:'unknown' } : null);
      let targetPath = target; let conflictDoc = conflict;
      const decision = decisions[sourcePath];
      if (conflict && !decision) { results.push({ path:sourcePath,status:'conflict',conflict:true,message:sameHash ? `Identical content already exists as ${sameHash.filename}.` : `A file named ${path.basename(target)} already exists in this category.` }); continue; }
      if (conflict && decision === 'skip') { results.push({path:sourcePath,status:'skipped',message:'Upload skipped by choice.'});continue; }
      if (conflict && decision === 'replace') {
        if (conflict.source_kind !== 'upload' || !conflict.id) { results.push({path:sourcePath,status:'conflict',conflict:true,message:'This conflict is not a TDMS-managed copy, so it cannot be replaced. Choose Keep both or Skip.'});continue; }
        targetPath = conflict.original_path; conflictDoc = conflict;
      } else if (conflict && decision === 'keep-both') {
        const ext = path.extname(target), stem = path.basename(target, ext); let suffix = 2;
        do { targetPath = path.join(destination, `${stem} (${suffix++})${ext}`); } while (await fileExists(targetPath));
        conflictDoc = null;
      } else if (conflict) { results.push({path:sourcePath,status:'conflict',conflict:true,message:'Choose Skip, Keep both, or explicitly replace a TDMS-managed copy.'});continue; }
      const tempPath = `${targetPath}.tdms-${crypto.randomBytes(6).toString('hex')}.tmp`;
      let backupPath = null, processingWarning = null;
      try {
        await fs.copyFile(sourcePath, tempPath, require('node:fs').constants.COPYFILE_EXCL);
        if (await hashFile(tempPath) !== hash) throw new Error('Copied file hash does not match the selected source.');
        if (decision === 'replace' && conflictDoc) { backupPath = `${targetPath}.tdms-replaced-${Date.now()}`; await fs.rename(targetPath, backupPath); }
        await fs.rename(tempPath, targetPath);
        const targetStat = await fs.stat(targetPath);
        const doc = database.insertUpload({ filename:path.basename(targetPath),path:targetPath,extension,size:targetStat.size,hash,category,sourcePath,created:targetStat.birthtime.toISOString(),modified:targetStat.mtime.toISOString() });
        database.updatePathMetadata(doc.id, extractPathMetadata(sourcePath));
        if (backupPath) await fs.rm(backupPath, { force:true });
        if (!(extension === '.jpg' || extension === '.jpeg' || extension === '.png' || extension === '.tif' || extension === '.tiff') || category === categories[1]) {
          reportProgress(`Indexing ${path.basename(targetPath)}`);
          try {
            const extracted = await extractDocument(targetPath, extension, { ocrScannedPdf: extension === '.pdf' && category === categories[1] }); const metadata = mergePathMetadata(extractMetadata(extracted.text), sourcePath);
            database.updateExtraction({id:doc.id,extractedText:extracted.text,...metadata,extractionConfidence:extracted.confidence,extractionStatus:extracted.text.trim()?'complete':extracted.status,reviewStatus:'Needs Review'});
            if (!extracted.text.trim()) processingWarning = 'No text was extracted. The filename is indexed; retry processing or review the file manually.';
          } catch (error) { processingWarning = `Text extraction failed: ${error.message}`; const metadata=mergePathMetadata({assessmentDate:null,assessorName:null,qualification:null},sourcePath); database.updateExtraction({id:doc.id,extractedText:'',...metadata,extractionStatus:`error: ${error.message}`,reviewStatus:'Extraction Failed'}); }
        }
        reportProgress(`Saved ${path.basename(targetPath)}${processingWarning ? ' with an extraction warning' : ''}`);
        results.push({path:sourcePath,status:'complete',warning:processingWarning,message:processingWarning || 'Managed copy saved; source file was not changed.'});
      } catch (error) {
        await fs.rm(tempPath,{force:true}).catch(()=>{});
        if (backupPath && await fileExists(backupPath) && !(await fileExists(targetPath))) await fs.rename(backupPath,targetPath).catch(()=>{});
        throw error;
      }
    } catch (error) { results.push({path:sourcePath,status:'error',message:error.message}); }
  }
  return results;
}

async function restoreDatabase(sourcePath) {
  const validation = new DatabaseSync(sourcePath, { readOnly:true });
  try { const result = validation.prepare('PRAGMA integrity_check').get(); if (result.integrity_check !== 'ok') throw new Error('Selected backup failed SQLite integrity validation.'); }
  finally { validation.close(); }
  database.db.exec('PRAGMA wal_checkpoint(FULL)');
  const safetyCopy = `${databasePath}.before-restore-${Date.now()}`;
  await fs.copyFile(databasePath, safetyCopy);
  database.db.close();
  try { await fs.copyFile(sourcePath, databasePath); database = new DatabaseService(databasePath); }
  catch (error) { await fs.copyFile(safetyCopy,databasePath); database = new DatabaseService(databasePath); throw error; }
  selectedFolders.clear(); pickedFolders.clear(); for (const folder of database.folders()) selectedFolders.add(path.resolve(folder.path));
  if (folderMonitor) {
    folderMonitor.stop();
    if (database.getSettings().monitoring !== 'false') {
      for (const folder of database.folders()) folderMonitor.watchFolder(folder);
      for (const root of database.roots()) folderMonitor.watchRoot(root);
      folderMonitor.startReconciliation();
    }
  }
  return safetyCopy;
}

function extractMetadata(text) {
  const dateMatch = text.match(/(?:assessment\s+date|date\s+of\s+assessment)\s*[:\-]?\s*(\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}-\d{2}-\d{2})/i);
  const assessorMatch = text.match(/(?:assessor(?:'s)?\s+name|assessor)\s*[:\-]\s*([^\r\n]+)/i);
  const qualificationMatch = text.match(/(?:qualification|qualifications?)\s*[:\-]\s*([^\r\n]+)/i);
  return { assessmentDate: dateMatch?.[1] || null, assessorName: assessorMatch?.[1]?.trim() || null,
    qualification: qualificationMatch?.[1]?.trim() || null };
}

function extractPathMetadata(filePath) {
  const segments = path.dirname(path.resolve(filePath)).split(/[\\/]+/).filter(Boolean);
  let assessmentDate = null;
  let qualification = null;
  for (const segment of [...segments].reverse()) {
    if (!assessmentDate) {
      let match = segment.match(/^(\d{1,2})[-_.](\d{1,2})[-_.](\d{4})$/);
      if (match) assessmentDate = `${match[1]}/${match[2]}/${match[3]}`;
      else {
        match = segment.match(/^(\d{4})[-_.](\d{1,2})[-_.](\d{1,2})$/);
        if (match) assessmentDate = `${match[3]}/${match[2]}/${match[1]}`;
      }
      if (assessmentDate && !normalizeAssessmentDate(assessmentDate)) assessmentDate = null;
    }
    if (!qualification && /(?:^|[\s_-])NC[\s_-]*(?:I{1,3}|IV|V|[1-9])(?:$|[\s_-])/i.test(segment)) {
      qualification = segment.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
    }
  }
  return { assessmentDate, qualification };
}

function mergePathMetadata(metadata, filePath) {
  const fromPath = extractPathMetadata(filePath);
  return {
    ...metadata,
    assessmentDate: metadata.assessmentDate || fromPath.assessmentDate,
    qualification: metadata.qualification || fromPath.qualification,
    assessorName: metadata.assessorName || null
  };
}

function createWindow() {
  const window = new BrowserWindow({ width: 1440, height: 900, minWidth: 1100, minHeight: 700,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true,
      nodeIntegration: false, sandbox: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    let allowed = false;
    try {
      const target = new URL(url);
      const localFile = isFrontendFileUrl(target);
      const devServer = !app.isPackaged && target.protocol === 'http:' && target.hostname === 'localhost' && target.port === '4200';
      allowed = localFile || devServer;
    } catch { /* invalid destination */ }
    if (!allowed) event.preventDefault();
  });
  if (app.isPackaged) window.loadFile(frontendEntry());
  else window.loadURL('http://localhost:4200/#/dashboard').catch(error => {
    if (window.isDestroyed()) return;
    console.warn(`Angular dev server is unavailable (${error.message}); loading the built local frontend instead.`);
    window.loadFile(frontendEntry()).catch(fallbackError => {
      console.error(`Could not load the built frontend at ${frontendEntry()}: ${fallbackError.message}`);
    });
  });
}

function frontendEntry() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'frontend', 'index.html')
    : path.resolve(__dirname, '..', 'frontend', 'tdms-frontend', 'dist', 'tdms-frontend', 'browser', 'index.html');
}

function isFrontendFileUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    if (url.protocol !== 'file:') return false;
    const resolved = path.resolve(fileURLToPath(url));
    const entry = path.resolve(frontendEntry());
    return resolved === entry || resolved === path.dirname(entry);
  } catch { return false; }
}

app.whenReady().then(() => {
  const smokeMode = process.argv.includes('--poc-smoke');
  const dataDirectory = smokeMode
    ? fs.mkdtemp(path.join(os.tmpdir(), 'tdms-poc-db-'))
    : Promise.resolve(app.getPath('userData'));
  return dataDirectory.then(async folder => {
    databasePath = path.join(folder, 'tdms-poc.sqlite');
    database = new DatabaseService(databasePath);
    for (const selected of database.folders()) selectedFolders.add(path.resolve(selected.path));
    registerIpc();
    if (smokeMode) {
      try { await runSmokeChecks(folder); console.log('TDMS PoC Electron checks passed.'); }
      catch (error) { console.error('TDMS PoC Electron checks failed:', error); process.exitCode = 1; }
      finally {
        database?.db.close();
        database = undefined;
        await fs.rm(folder, { recursive: true, force: true });
        app.quit();
      }
      return;
    }
    createWindow();
    startFolderMonitoring();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
});
app.on('before-quit', () => {
  folderMonitor?.stop(); folderMonitor = undefined;
  if (database) {
    try { database.db.close(); } catch { /* Already closed by the PoC smoke check. */ }
    database = undefined;
  }
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

module.exports = { DatabaseService, scanFolder, scanRoot, discoverRoot, parseRootDateFolder, rootDocumentMetadata, hashFile, extractMetadata, extractPathMetadata, previewFile };

function startFolderMonitoring() {
  folderMonitor = new FolderMonitor();
  folderMonitor.on('error', error => {
    console.error(`Folder monitoring error for ${error.path}: ${error.message}`);
    sendProgress({phase:'failed',current:0,total:0,percent:null,message:`Folder monitoring could not watch ${error.path}: ${error.message}`});
  });
  folderMonitor.on('change', event => { if(event.rootId)void reconcileRoot(event.rootId);else void reconcileFolder(event.folderId); });
  folderMonitor.on('reconcile', () => { void reconcileFolders(true); void reconcileRoots(true); });
  folderMonitor.on('error', error => sendProgress(`Monitoring could not watch ${error.path}: ${error.message}`));
  if (database.getSettings().monitoring !== 'false') {
      for (const folder of database.folders()) folderMonitor.watchFolder(folder);
      for (const root of database.roots()) folderMonitor.watchRoot(root);
    for (const root of database.roots()) folderMonitor.watchRoot(root);
    folderMonitor.startReconciliation();
  }
  // Reconcile all selected folders once after startup; monitoring preference
  // controls ongoing watching, not this one-time recovery check.
  void reconcileFolders(false);
  void reconcileRoots(false);
}

async function reconcileFolders(enabledOnly) {
  for (const folder of database.folders()) {
    if (enabledOnly && (!folder.monitoring_enabled || database.getSettings().monitoring === 'false')) continue;
    await reconcileFolder(folder.id);
  }
}

async function reconcileFolder(id) {
  if (monitoringScans.has(id)) return;
  const folder = database.folders().find(item => item.id === id);
  if (!folder) return;
  monitoringScans.add(id);
  try {
    const result = await scanFolder(folder.path, sendProgress);
    const processed = await processChangedFiles(result, sendProgress);
    sendProgress({phase:'complete',current:1,total:1,percent:100,message:`Folder check complete · ${result.summary.new} new, ${result.summary.changed} changed, ${result.summary.missing} unavailable; ${processed} processed`});
  } catch (error) { sendProgress({phase:'failed',current:0,total:0,percent:null,message:`Folder check failed for ${folder.path}: ${error.message}`}); }
  finally { monitoringScans.delete(id); }
}

async function reconcileRoots(enabledOnly) {
  for(const root of database.roots()){
    if(enabledOnly&&(!root.monitoring_enabled||database.getSettings().monitoring==='false'))continue;
    await reconcileRoot(root.id);
  }
}

async function reconcileRoot(id) {
  const key=`root:${id}`;if(monitoringScans.has(key))return;
  const root=database.roots().find(item=>item.id===id);if(!root)return;
  monitoringScans.add(key);
  try{await scanRoot(root.path,sendProgress)}
  catch(error){sendProgress({phase:'failed',current:0,total:0,percent:null,message:`Root scan failed for ${root.path}: ${error.message}`})}
  finally{monitoringScans.delete(key)}
}

function sendProgress(message) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('tdms:progress', message);
  }
}

async function runSmokeChecks(tempDirectory) {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const sampleDirectory = path.resolve(__dirname, '..', 'samples');
  const scanEvents=[];
  const firstScan = await scanFolder(sampleDirectory, event=>scanEvents.push(event));
  const scanningEvents=scanEvents.filter(event=>event.phase==='scanning');
  assert(scanningEvents.length>0&&scanningEvents.at(-1).percent===90&&scanningEvents.every(event=>event.percent>=0&&event.percent<=90), 'Scan percentage progress did not advance through the supported files.');
  assert(firstScan.summary.scanned >= 3, 'Expected the synthetic PDF, DOCX, and TIFF samples.');
  assert(firstScan.summary.unsupported >= 1, 'Expected one unsupported synthetic file.');
  const files = database.all();
  assert(files.length >= 3, 'Expected sample files in SQLite.');
  const extraction = require('./services/document-processing').extractDocument;
  const expectedMetadata = {
    '.pdf': { assessmentDate: '15/03/2026', assessorName: 'Maria Santos', qualification: 'Bread and Pastry Production NC II' },
    '.docx': { assessmentDate: '25/03/2026', assessorName: 'Ana Reyes', qualification: 'Electrical Installation and Maintenance NC II' },
    '.tiff': { assessmentDate: '20/03/2026', assessorName: 'Juan Dela Cruz', qualification: 'Cookery NC II' }
  };
  for (const doc of files) {
    const result = await extraction(doc.original_path, doc.extension);
    const metadata = extractMetadata(result.text);
    const expected = expectedMetadata[doc.extension];
    assert(Boolean(result.text.trim()), `${doc.extension} extraction returned no text.`);
    for (const field of Object.keys(expected)) assert(metadata[field] === expected[field], `${doc.extension} ${field} did not match the synthetic sample.`);
    database.updateExtraction({ id: doc.id, extractedText: result.text, ...metadata,
      extractionStatus: result.text ? 'complete' : result.status,
      reviewStatus: metadata.assessmentDate && metadata.assessorName ? 'review' : 'needs-review' });
  }
  const selectedRoot=path.join(tempDirectory,'selected-folder-scan');
  const selectedPath=path.join(selectedRoot,'COK NC II','15-03-2026');
  await fs.mkdir(path.join(selectedPath,'nested'),{recursive:true});
  const selectedDocx=path.join(selectedPath,'ALCAZAR COK.docx');
  const selectedPdf=path.join(selectedPath,'nested','results.pdf');
  await fs.copyFile(path.join(sampleDirectory,'assessment-requirements.docx'),selectedDocx);
  await fs.copyFile(path.join(sampleDirectory,'nested','assessment-indexfixture987.pdf'),selectedPdf);
  database.addFolder(selectedRoot,categories[1]);
  const selectedFolder=database.folderByPath(selectedRoot);
  const selectedFirst=await scanFolder(selectedRoot);
  assert(selectedFirst.summary.new===2&&database.query({folderId:selectedFolder.id}).total===2,'A confirmed selected-folder scan did not populate its Dashboard document result set.');
  const pathDerived=database.getByPath.get(selectedDocx);
  assert(pathDerived.assessment_date==='15/03/2026'&&pathDerived.assessment_date_iso==='2026-03-15'&&pathDerived.qualification==='COK NC II'&&pathDerived.assessor_name===null, `Folder metadata mapping failed: ${JSON.stringify({date:pathDerived.assessment_date,iso:pathDerived.assessment_date_iso,qualification:pathDerived.qualification,assessor:pathDerived.assessor_name,parsed:extractPathMetadata(selectedDocx),errors:selectedFirst.errors})}`);
  assert(mergePathMetadata({assessmentDate:null,assessorName:null,qualification:null},selectedDocx).assessorName===null, 'A filename was incorrectly treated as an assessor name.');
  assert(extractPathMetadata(path.join(tempDirectory,'COK NC II','26','image.tiff')).assessmentDate===null, 'A year-only folder was incorrectly treated as a full assessment date.');
  const selectedAgain=await scanFolder(selectedRoot);
  assert(selectedAgain.summary.unchanged===2&&database.query({folderId:selectedFolder.id}).total===2,'Selected-folder rescan duplicated or lost indexed documents.');
  await fs.unlink(selectedPdf);
  assert((await scanFolder(selectedRoot)).summary.missing===1,'Selected-folder scan did not mark a deleted file unavailable.');
  assert(database.search('laminated').length > 0, 'FTS5 could not find extracted PDF text.');
  assert(database.search('indexfixture987').length > 0, 'FTS5 could not find a filename token.');
  assert(database.search('Maria Santos').length > 0, 'FTS5 could not find an assessor.');
  assert(database.search('Cookery').length > 0, 'FTS5 could not find a qualification.');
  const categorized = database.updateCategory(files[0].id, categories[0]);
  assert(categorized.category === 'Assessment Requirements', 'Document category update failed.');
  assert(database.get(files[0].id).filename === files[0].filename, 'SQLite record could not be retrieved.');
  const tiff = database.all().find(doc => doc.extension === '.tiff');
  assert(tiff && /Juan Dela Cruz/.test(tiff.extracted_text), 'Offline TIFF OCR did not produce the expected assessor name.');
  assert(tiff.assessment_date === '20/03/2026' && tiff.qualification === 'Cookery NC II', 'TIFF metadata did not match the sample.');
  const tiffPreview=await previewFile(tiff.original_path,tiff.extension);
  assert(tiffPreview?.mimeType==='image/jpeg'&&Buffer.from(tiffPreview.data,'base64').subarray(0,3).equals(Buffer.from([255,216,255]))&&tiffPreview.pageCount===1, 'TIFF preview was not converted to a browser image with page information.');
  database.updateCategory(tiff.id,categories[1]);
  const indexingEvents=[];
  await processChangedFiles(firstScan,event=>indexingEvents.push(event));
  assert(indexingEvents.at(-1)?.phase==='indexing'&&indexingEvents.at(-1)?.percent===100,'Changed-document indexing did not complete its progress phase.');
  const indexSearchBefore = database.search('sanitation').length;
  const indexedAtBeforeRebuild = database.get(tiff.id).last_indexed_at;
  database.rebuildSearchIndex();
  assert(database.search('sanitation').length === indexSearchBefore, 'FTS rebuild changed stored-content search results.');
  assert(database.get(tiff.id).last_indexed_at === indexedAtBeforeRebuild, 'Index rebuild touched document processing metadata.');
  const hashes = await Promise.all(files.map(async doc => [doc.file_hash, await hashFile(doc.original_path)]));
  assert(hashes.every(([before, after]) => before === after), 'A sample file hash changed after read-only processing.');
  const unchangedRescan = await scanFolder(sampleDirectory);
  assert(unchangedRescan.summary.unchanged === files.length, 'Unchanged documents were not recognized on rescan.');
  assert(files.filter(doc => expectedMetadata[doc.extension]).every(doc => database.get(doc.id).extraction_status === 'complete'), 'Unchanged document extraction state was reset.');

  const changingDirectory = path.join(tempDirectory, 'incremental');
  await fs.mkdir(changingDirectory);
  const changingFile = path.join(changingDirectory, 'change.pdf');
  await fs.writeFile(changingFile, 'synthetic initial content');
  assert((await scanFolder(changingDirectory)).summary.new === 1, 'New file was not identified.');
  const rowCountAfterFirstScan = database.db.prepare('SELECT COUNT(*) AS total FROM documents WHERE original_path=?').get(changingFile).total;
  assert((await scanFolder(changingDirectory)).summary.unchanged === 1, 'Unchanged file was not identified.');
  assert(database.db.prepare('SELECT COUNT(*) AS total FROM documents WHERE original_path=?').get(changingFile).total === rowCountAfterFirstScan, 'A duplicate path was inserted.');
  await fs.writeFile(changingFile, 'synthetic changed content');
  assert((await scanFolder(changingDirectory)).summary.changed === 1, 'Changed file was not identified.');
  await fs.unlink(changingFile);
  assert((await scanFolder(changingDirectory)).summary.missing === 1, 'Deleted file was not marked unavailable.');
  const moveRoot=path.join(tempDirectory,'move-detection'); const moveFrom=path.join(moveRoot,'before'); const moveTo=path.join(moveRoot,'after');
  await fs.mkdir(moveFrom,{recursive:true}); await fs.mkdir(moveTo,{recursive:true}); database.addFolder(moveRoot,categories[1]);
  const beforeMove=path.join(moveFrom,'moved.pdf'); const afterMove=path.join(moveTo,'moved.pdf'); await fs.writeFile(beforeMove,'synthetic moved file');
  await scanFolder(moveRoot); const moveRecord=database.getByPath.get(beforeMove); await fs.rename(beforeMove,afterMove);
  const moveResult=await scanFolder(moveRoot);
  assert(moveResult.summary.moved===1 && database.getByPath.get(afterMove)?.id===moveRecord.id,'Moved file path was not reconciled to its existing document record.');
  const filtered = database.query({ category: 'Assessment Requirements', page: 1, pageSize: 1 });
  assert(filtered.items.length === 1 && filtered.total >= 1, 'Parameterized filter and pagination failed.');
  assert(database.query({ query: 'Maria Santos', page: 1, pageSize: 5 }).items.some(doc => doc.assessor_name === 'Maria Santos'), 'FTS5 pagination query failed.');
  await runMigrationChecks(tempDirectory);
  await runUploadChecks(tempDirectory, sampleDirectory);
  await runRootWorkflowChecks(tempDirectory,sampleDirectory);
  console.log(JSON.stringify({ electron: process.versions.electron, node: process.versions.node, sqliteVersion: process.versions.sqlite,
    filesScanned: firstScan.summary.scanned, unsupported: firstScan.summary.unsupported,
    sqlite: 'pass', fts5: 'pass', pdf: 'pass', docx: 'pass', tiffOcr: 'pass', metadata: 'pass',
    integrity: hashes.length, incremental: 'new/unchanged/changed/missing pass', searchRebuild: 'pass',
    scanProgress:'count/percentage/indexing pass', selectedFolderScan:'new/unchanged/missing and Dashboard query pass', rootDiscovery:'both/partial/invalid root checks pass', rootTiffIndexing:'metadata-only and incremental pass', pathMetadata:'legacy metadata pass', selectedFolderPersistence:'database reopen pass', tiffPreview:'TIFF page-to-JPEG pass', filteredPagination: 'pass', legacyMigration: 'pass', uploadCopyDuplicateHandling: 'pass', movedFileReconciliation:'pass' }));
}

async function runRootWorkflowChecks(tempDirectory,sampleDirectory){
  const assert=(condition,message)=>{if(!condition)throw new Error(message)};
  const rootPath=path.join(tempDirectory,'TESDA ASSESSMENT');
  const appPath=path.join(rootPath,'APPLICATION FORM','BPP NC 2','11-6-26','Student One.tiff');
  const resultPath=path.join(rootPath,'ASSESSMENT RESULT','COK NC 2','5-13-26','GOROLAN HSK.tiff');
  const extraPath=path.join(rootPath,'ASSESSMENT RESULT','Future Qualification NC III','1-2-27','Competency Sheet.tiff');
  await fs.mkdir(path.dirname(appPath),{recursive:true});await fs.mkdir(path.dirname(resultPath),{recursive:true});await fs.mkdir(path.dirname(extraPath),{recursive:true});
  const sampleTiff=path.join(sampleDirectory,'nested','assessment-results.tiff');
  await Promise.all([fs.copyFile(sampleTiff,appPath),fs.copyFile(sampleTiff,resultPath),fs.copyFile(sampleTiff,extraPath)]);
  const onlyAppRoot=path.join(tempDirectory,'only-application');await fs.mkdir(path.join(onlyAppRoot,'APPLICATION FORM'),{recursive:true});
  const onlyResultRoot=path.join(tempDirectory,'only-result');await fs.mkdir(path.join(onlyResultRoot,'Assessment Results'),{recursive:true});
  const invalidRoot=path.join(tempDirectory,'invalid-root');await fs.mkdir(path.join(invalidRoot,'random'),{recursive:true});
  const partialApp=await discoverRoot(onlyAppRoot),partialResult=await discoverRoot(onlyResultRoot),invalid=await discoverRoot(invalidRoot);
  assert(partialApp.valid&&partialApp.warnings.length===1,'Application Form-only root was not accepted with a warning.');
  assert(partialResult.valid&&partialResult.warnings.length===1,'Assessment Result-only root was not accepted with a warning.');
  assert(!invalid.valid&&!!invalid.message,'Unrecognized root did not return a useful validation message.');
  const discovery=await discoverRoot(rootPath);
  assert(discovery.valid&&discovery.categories.length===2&&discovery.supportedFiles===3,'Root discovery missed a category or supported TIFF.');
  assert(parseRootDateFolder('11-6-26')?.iso==='2026-11-06'&&parseRootDateFolder('5-13-26')?.iso==='2026-05-13','M-D-YY date folders were parsed incorrectly.');
  assert(parseRootDateFolder('15-03-2026')?.iso==='2026-03-15','DD-MM-YYYY assessment date folder was not parsed.');
  assert(!parseRootDateFolder('2-30-26')&&!parseRootDateFolder('26'),'Invalid and year-only date folder names were accepted.');
  const root=database.addRoot(rootPath);
  const replacementRoot=path.join(rootPath,'replacement-root');
  database.addRoot(replacementRoot);
  assert(database.roots().length===1&&database.roots()[0].path===replacementRoot,'Adding a root did not replace the previous selected root.');
  database.addRoot(rootPath);
  const originalHashes=await Promise.all([appPath,resultPath,extraPath].map(hashFile));
  const first=await scanRoot(root.path);
  assert(first.summary.indexed===3&&first.summary.errors===0,'Root scan failed to index all synthetic TIFFs without OCR.');
  const appDoc=database.getByPath.get(appPath),resultDoc=database.getByPath.get(resultPath),extraDoc=database.getByPath.get(extraPath);
  assert(appDoc.workflow_category==='Application Form'&&appDoc.application_date==='2026-11-06'&&appDoc.assessment_date===null&&appDoc.student_name==='Student One','Application Form metadata was mapped incorrectly.');
  assert(database.setReviewStatus(appDoc.id,'Verified').review_status==='Verified','Application Form could not be verified using application date and student name.');
  assert(resultDoc.workflow_category==='Assessment Result'&&resultDoc.assessment_date==='2026-05-13'&&resultDoc.application_date===null&&resultDoc.student_name===null&&resultDoc.assessor_name==='GOROLAN'&&resultDoc.detected_assessor_name==='GOROLAN','Assessment Result metadata or assessor first-name detection was incorrect.');
  assert(database.query({assessor:'GOROLAN'}).total===1,'Filename-derived assessor was not filterable.');
  assert(extraDoc.qualification==='Future Qualification NC III'&&database.qualifications('Assessment Result').includes('Future Qualification NC III'),'An additional qualification was not discovered dynamically.');
  assert([appDoc,resultDoc,extraDoc].every(doc=>doc.page_count===1&&doc.extraction_status==='not-required'&&doc.extracted_text===null),'Folder TIFFs ran extraction or did not store TIFF page counts.');
  assert(database.query({category:'Application Form',dateKind:'application',dateFrom:'2026-11-06',dateTo:'2026-11-06'}).total===1,'Application date filtering failed.');
  assert(database.query({category:'Assessment Result',dateKind:'assessment',dateFrom:'2026-05-13',dateTo:'2026-05-13'}).total===1,'Assessment date filtering failed.');
  const movedPath=path.join(rootPath,'ASSESSMENT RESULT','Future Qualification NC III','1-2-27','Renamed Sheet.tiff');
  await fs.rename(extraPath,movedPath);
  const second=await scanRoot(root.path);
  assert(second.summary.unchanged===2&&second.summary.moved===1&&database.getByPath.get(movedPath)?.id===extraDoc.id,'Root reconciliation did not preserve the record for a moved file.');
  assert(database.getByPath.get(appPath).extraction_status==='not-required','Unchanged folder TIFFs were reprocessed.');
  assert(JSON.stringify(originalHashes)===JSON.stringify(await Promise.all([appPath,resultPath,movedPath].map(hashFile))),'Root scan modified a source TIFF.');
  return {discovered:discovery.supportedFiles,indexed:first.summary.indexed,qualifications:discovery.qualifications.length};
}

async function runMigrationChecks(tempDirectory) {
  const filePath = path.join(tempDirectory, 'legacy.sqlite');
  const legacy = new DatabaseSync(filePath);
  legacy.exec(`CREATE TABLE documents(
    id INTEGER PRIMARY KEY,filename TEXT NOT NULL,original_path TEXT NOT NULL UNIQUE,extension TEXT NOT NULL,
    file_size INTEGER NOT NULL,file_hash TEXT NOT NULL,category TEXT,qualification TEXT,assessment_date TEXT,
    assessor_name TEXT,extracted_text TEXT,extraction_status TEXT NOT NULL DEFAULT 'pending',
    review_status TEXT NOT NULL DEFAULT 'needs-review',last_indexed_at TEXT,modified_at TEXT,available INTEGER NOT NULL DEFAULT 1);
    CREATE VIRTUAL TABLE documents_fts USING fts5(filename,extracted_text,assessor_name,qualification,content='documents',content_rowid='id');
    CREATE TRIGGER documents_ai AFTER INSERT ON documents BEGIN INSERT INTO documents_fts(rowid,filename,extracted_text,assessor_name,qualification) VALUES(new.id,new.filename,coalesce(new.extracted_text,''),coalesce(new.assessor_name,''),coalesce(new.qualification,'')); END;`);
  legacy.prepare(`INSERT INTO documents(id,filename,original_path,extension,file_size,file_hash,category,qualification,assessment_date,assessor_name,extracted_text,extraction_status,review_status,available)
    VALUES(1,'legacy.pdf','C:/fixture/legacy.pdf','.pdf',20,'legacy-hash','Assessment Results','Cookery NC II','20/03/2026','Teacher A','legacysearchtoken','complete','review',1)`).run();
  legacy.close();
  const migrated = new DatabaseService(filePath);
  try {
    const row = migrated.get(1);
    if (!row || row.extracted_text !== 'legacysearchtoken' || row.source_kind !== 'folder' || row.review_status !== 'Needs Review') throw new Error('Legacy migration did not preserve or normalize the existing record.');
    if (migrated.dashboardSummary().assessmentResults !== 1) throw new Error('Dashboard assessment-result total did not include the legacy plural category.');
    if (migrated.query({ query:'legacysearchtoken', category:'Assessment Results' }).total !== 1) throw new Error('Legacy FTS data was not available after migration.');
    if (migrated.db.prepare('PRAGMA user_version').get().user_version !== 2) throw new Error('Schema version was not recorded.');
    migrated.addFolder('C:/fixture','Assessment Results');
    const folder = migrated.folders()[0];
    migrated.db.prepare('UPDATE documents SET folder_id=? WHERE id=1').run(folder.id);
    migrated.updateMetadata(1,{assessor_name:'Teacher B'});
    if (migrated.query({query:'Teacher B',folderId:folder.id}).total !== 1) throw new Error('Edited assessor was not searchable through FTS5.');
    migrated.setReviewStatus(1,'Verified');
    migrated.removeFolder(folder.id);
    if (!migrated.get(1) || migrated.get(1).folder_id !== null) throw new Error('Removing a selected folder removed its document record.');
  } finally { migrated.db.close(); }
  const selectedFolderPath=path.join(tempDirectory,'selected-folder-reopen.sqlite');
  const beforeReopen=new DatabaseService(selectedFolderPath);
  beforeReopen.addFolder('C:/selected-folder','Assessment Results');
  beforeReopen.db.close();
  const afterReopen=new DatabaseService(selectedFolderPath);
  try {
    if(afterReopen.folders().length!==1||afterReopen.folders()[0].path!=='C:/selected-folder')throw new Error('Selected folder was not retained after reopening the database.');
  } finally { afterReopen.db.close(); }
}

async function runUploadChecks(tempDirectory, sampleDirectory) {
  const sourceA = path.join(tempDirectory,'upload-a','assessment-requirements.docx');
  const sourceB = path.join(tempDirectory,'upload-b','assessment-requirements.docx');
  await fs.mkdir(path.dirname(sourceA),{recursive:true}); await fs.mkdir(path.dirname(sourceB),{recursive:true});
  await fs.copyFile(path.join(sampleDirectory,'assessment-requirements.docx'),sourceA);
  await fs.copyFile(sourceA,sourceB);
  const sourceHash = await hashFile(sourceA);
  const firstConflict = await uploadFiles([sourceA],categories[0]);
  if (!firstConflict[0].conflict) throw new Error('Content already indexed from a selected folder was not detected as a duplicate.');
  const first = await uploadFiles([sourceA],categories[0],{[path.resolve(sourceA)]:'keep-both'});
  if (first[0].status !== 'complete') throw new Error(`Managed upload failed: ${first[0].message}`);
  const conflicts = await uploadFiles([sourceB],categories[0]);
  if (!conflicts[0].conflict) throw new Error('Identical upload content was not detected.');
  const kept = await uploadFiles([sourceB],categories[0],{[path.resolve(sourceB)]:'keep-both'});
  if (kept[0].status !== 'complete') throw new Error('Keep-both duplicate decision failed.');
  if ((await hashFile(sourceA)) !== sourceHash || (await hashFile(sourceB)) !== sourceHash) throw new Error('Upload changed an original source file.');
  const docs = database.db.prepare("SELECT * FROM documents WHERE source_kind='upload' ORDER BY id DESC LIMIT 2").all();
  if (docs.length !== 2 || docs.some(doc=>!doc.original_path.includes(`${path.sep}documents${path.sep}`))) throw new Error('Uploaded copies were not stored in the managed category directory.');
  const skipped = await uploadFiles([sourceA],categories[0],{[path.resolve(sourceA)]:'skip'});
  if (skipped[0].status !== 'skipped') throw new Error('Skip duplicate decision failed.');
}
