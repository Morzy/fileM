import type { AppSnapshot, Asset, Category, LegacyRecord, Library, LLMCandidate, LLMConfig, LLMSettings, Metadata, PreparedImport, SearchPage, SearchQuery, FileTask, IndexedFilePage, ImportOptions } from '../../electron/storage-types';
export type * from '../../electron/storage-types';
export { emptyMetadata } from '../../electron/storage-types';
export interface ElectronAPI {
  snapshot(): Promise<AppSnapshot>;
  createLibrary(root: string, name: string): Promise<Library>;
  switchLibrary(id: number): Promise<void>;
  addCategory(libraryId: number, name: string): Promise<Category>;
  selectFolder(): Promise<string | null>;
  selectFiles(): Promise<string[]>;
  pathForFile(file: File): string;
  prepareImport(libraryId: number, paths: string[]): Promise<PreparedImport[]>;
  importFile(taskId: string, libraryId: number, source: string, categoryId: number, metadata: Metadata, options?: ImportOptions): Promise<Asset>;
  cancelTask(id: string): void;
  retryTask(id: string): Promise<void>;
  onTask(callback: (task: FileTask) => void): () => void;
  search(query: SearchQuery): Promise<SearchPage>;
  companies(): Promise<string[]>;
  asset(id: number): Promise<Asset>;
  addRecord(libraryId: number, categoryId: number, fileName: string): Promise<Asset>;
  editAsset(id: number, metadata: Metadata): Promise<Asset>;
  relocate(taskId: string, id: number, categoryId: number, fileName: string): Promise<Asset>;
  deleteAsset(id: number): Promise<void>;
  openAsset(id: number): Promise<void>;
  locateAsset(id: number): Promise<void>;
  openIndexedFile(id: number): Promise<void>;
  locateIndexedFile(id: number): Promise<void>;
  indexedFiles(assetId: number, term: string, limit: number, offset: number, regex?: boolean): Promise<IndexedFilePage>;
  refreshFolderIndex(id: number): Promise<Asset>;
  legacy(term: string, limit: number, offset: number): Promise<{
    rows: LegacyRecord[];
    total: number;
  }>;
  getLLMConfig(): Promise<LLMConfig>;
  saveLLMConfig(settings: LLMSettings): Promise<LLMConfig>;
  analyze(id: string, rawText: string, fileName: string, categories: string[]): Promise<LLMCandidate>;
  cancelAnalysis(id: string): void;
  openDataDirectory(): Promise<void>;
}
declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
