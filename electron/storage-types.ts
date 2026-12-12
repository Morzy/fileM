export interface Metadata {
  title: string;
  company: string;
  password: string;
  tags: string[];
  description: string;
  rawText: string;
  extra: Record<string, unknown>;
}
export const emptyMetadata = (): Metadata => ({
  title: '',
  company: '',
  password: '',
  tags: [],
  description: '',
  rawText: '',
  extra: {}
});
export interface Library {
  id: number;
  name: string;
  root: string;
  createdAt: string;
  available?: boolean;
  error?: string;
}
export interface Category {
  id: number;
  libraryId: number;
  name: string;
}
export type AssetState = 'active' | 'pending-cleanup' | 'missing' | 'deleted';
export type AssetKind = 'file' | 'directory';
export interface ImportOptions {
  skipImageIndex?: boolean;
}
export interface Asset extends Metadata {
  // record 仅保存文件名供搜索；reference 表示文件夹原地索引。
  storageMode?: 'managed' | 'reference' | 'record';
  skipImageIndex?: boolean;
  kind: AssetKind;
  id: number;
  libraryId: number;
  categoryId: number;
  libraryName: string;
  root: string;
  categoryName: string;
  relativePath: string;
  fileName: string;
  originalName: string;
  sourcePath: string;
  size: number;
  importedAt: string;
  modifiedAt: string;
  state: AssetState;
}
export interface AssetInput extends Metadata {
  storageMode?: 'managed' | 'reference' | 'record';
  skipImageIndex?: boolean;
  kind: AssetKind;
  libraryId: number;
  categoryId: number;
  relativePath: string;
  fileName: string;
  originalName: string;
  sourcePath: string;
  size: number;
  importedAt: string;
  modifiedAt: string;
  state: AssetState;
}
export interface SearchQuery {
  term?: string;
  libraryId?: number;
  category?: string;
  company?: string;
  limit?: number;
  offset?: number;
  includeDeleted?: boolean;
  regex?: boolean;
}
export interface SearchPage {
  rows: SearchHit[];
  total: number;
}
export interface IndexedFile {
  id: number;
  assetId: number;
  relativePath: string;
  fileName: string;
  size: number;
  modifiedAt: string;
}
export interface IndexedFilePage {
  rows: IndexedFile[];
  total: number;
}
export interface SearchHit extends Asset {
  matchedFiles?: IndexedFile[];
  matchedFileCount?: number;
}
export interface LegacyRecord {
  id: number;
  filePath: string;
  fileName: string;
  type: string;
  scannedAt: string;
}
export interface Identity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}
export interface DirectoryScanProgress {
  files: number;
  directories: number;
  size: number;
}
export type TaskStage = 'planned' | 'target-created' | 'ready' | 'committed' | 'pending-cleanup' | 'done' | 'failed' | 'cancelled' | 'needs-review';
export interface FileTask {
  // 新文件任务优先直接重命名，跨文件系统时退回复制；未设置的普通文件任务沿用摘要校验。
  transferMode?: 'rename' | 'copy';
  // 独占占位文件用于保护目标名称和回退来源，避免覆盖已有文件。
  reservationIdentity?: Identity;
  rollbackIdentity?: Identity;
  // 扫描结束前总量未知，展示已发现的文件数、子目录数和累计容量。
  scanProgress?: DirectoryScanProgress;
  // 原地扫描结果仅供最终提交内部索引使用，不保存搬运清单。
  entries?: DirectoryEntry[];
  id: string;
  kind: 'import' | 'rename' | 'move' | 'delete';
  libraryId: number;
  assetId?: number;
  source: string;
  target: string;
  sourceIdentity: Identity;
  targetIdentity?: Identity;
  digest?: string;
  stage: TaskStage;
  error?: string;
  asset: AssetInput;
  createdAt: string;
}
export interface DirectoryEntry {
  relativePath: string;
  kind: AssetKind;
  sourceIdentity: Identity;
}
export interface StorageInfo {
  ready: boolean;
  dataPath: string;
  totalRecords: number;
  legacyRecords: number;
  error?: string;
}
export type StorageCommand = {
  operation: 'libraries';
} | {
  operation: 'createLibrary';
  root: string;
  name: string;
} | {
  operation: 'categories';
  libraryId?: number;
} | {
  operation: 'addCategory';
  libraryId: number;
  name: string;
} | {
  operation: 'addRecord';
  libraryId: number;
  categoryId: number;
  fileName: string;
} | {
  operation: 'deleteRecord';
  id: number;
} | {
  operation: 'asset';
  id: number;
} | {
  operation: 'assetByPath';
  libraryId: number;
  relativePath: string;
} | {
  operation: 'search';
  query: SearchQuery;
} | {
  operation: 'assetAtSource';
  source: string;
} | {
  operation: 'assetContainingPath';
  libraryId: number;
  relativePath: string;
} | {
  operation: 'assetsUnderPath';
  libraryId: number;
  relativePath: string;
} | {
  operation: 'companies';
} | {
  operation: 'indexedFile';
  id: number;
} | {
  operation: 'indexedFiles';
  regex?: boolean;
  assetId: number;
  term: string;
  limit: number;
  offset: number;
} | {
  operation: 'indexDirectory';
  assetId: number;
  entries: DirectoryEntry[];
  modifiedAt: string;
} | {
  operation: 'edit';
  id: number;
  metadata: Metadata;
} | {
  operation: 'state';
  id: number;
  state: AssetState;
} | {
  operation: 'taskSave';
  task: FileTask;
} | {
  operation: 'taskBegin';
  task: FileTask;
} | {
  operation: 'taskDetail';
  id: string;
} | {
  operation: 'tasks';
} | {
  operation: 'commit';
  task: FileTask;
} | {
  operation: 'legacy';
  term: string;
  limit: number;
  offset: number;
} | {
  operation: 'info';
} | {
  operation: 'close';
};
export type StorageRequest = StorageCommand & {
  requestId: number;
};
export interface StorageResponse {
  id: number;
  result?: unknown;
  error?: string;
}
export interface PreparedImport {
  kind: AssetKind;
  source: string;
  fileName: string;
  // 新文件夹在确认导入后才统计容量，准备队列时不提供大小。
  size?: number;
  categoryId: number;
  existing?: Asset;
}
export interface LLMConfig {
  baseUrl: string;
  model: string;
  hasKey: boolean;
  keyStorage: 'encrypted' | 'session' | 'none';
}
export interface LLMSettings {
  baseUrl: string;
  model: string;
  apiKey?: string;
  clearKey?: boolean;
}
export interface LLMCandidate {
  metadata: Partial<Metadata>;
  category?: string;
}
export interface AppSnapshot {
  libraries: Library[];
  categories: Category[];
  currentLibraryId: number | null;
  storage: StorageInfo;
  tasks: FileTask[];
  busy: boolean;
  error?: string;
}
