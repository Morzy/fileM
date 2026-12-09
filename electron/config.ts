import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { object } from './validation';
import type { LLMConfig, LLMSettings } from './storage-types';
export interface KeyVault {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}
interface SavedConfig {
  currentLibraryId: number | null;
  baseUrl: string;
  model: string;
  encryptedKey?: string;
}
export class ConfigStore {
  private value: SavedConfig = {
    currentLibraryId: null,
    baseUrl: 'https://api.openai.com/v1',
    model: ''
  };
  private sessionKey = '';
  private pending: Promise<void> = Promise.resolve();

  constructor(private file: string, private vault: KeyVault) {}

  async load(): Promise<void> {
    try {
      const value: unknown = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (!object(value)) {throw new Error('配置文件必须是对象');}
      this.value = {
        currentLibraryId: Number.isSafeInteger(value.currentLibraryId) && Number(value.currentLibraryId) > 0 ? Number(value.currentLibraryId) : null,
        baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : this.value.baseUrl,
        model: typeof value.model === 'string' ? value.model : '',
        encryptedKey: typeof value.encryptedKey === 'string' ? value.encryptedKey : undefined
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {throw new Error('读取 config.json 失败：' + (e as Error).message);}
    }
  }

  get currentLibraryId(): number | null {
    return this.value.currentLibraryId;
  }

  private async persist(value: SavedConfig): Promise<void> {
    await fs.mkdir(path.dirname(this.file), {
      recursive: true
    });
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      const file = await fs.open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify(value, null, 2), 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      await fs.rename(temporary, this.file);
      this.value = value;
    } catch (e) {
      await fs.unlink(temporary).catch(() => {});
      throw e;
    }
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  async setCurrentLibrary(id: number | null): Promise<void> {
    await this.serialize(() => this.persist({
      ...this.value,
      currentLibraryId: id
    }));
  }

  info(): LLMConfig {
    return {
      baseUrl: this.value.baseUrl,
      model: this.value.model,
      hasKey: !!(this.sessionKey || this.value.encryptedKey),
      keyStorage: this.sessionKey ? 'session' : this.value.encryptedKey ? 'encrypted' : 'none'
    };
  }

  key(): string {
    if (this.sessionKey) {return this.sessionKey;}
    if (!this.value.encryptedKey) {return '';}
    if (!this.vault.isEncryptionAvailable()) {throw new Error('当前系统无法解密已保存的密钥，请重新输入（仅用于当前会话）');}
    try {
      return this.vault.decryptString(Buffer.from(this.value.encryptedKey, 'base64'));
    } catch {
      throw new Error('无法解密已保存的密钥，请重新输入或清除密钥');
    }
  }

  async update(settings: LLMSettings): Promise<LLMConfig> {
    return this.serialize(() => this.updateNow(settings));
  }

  private async updateNow(settings: LLMSettings): Promise<LLMConfig> {
    if (!object(settings) || typeof settings.baseUrl !== 'string' || typeof settings.model !== 'string') {throw new Error('模型配置格式错误');}
    let url: URL;
    try {
      url = new URL(settings.baseUrl);
    } catch {
      throw new Error('Base URL 无效');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {throw new Error('Base URL 必须是无凭据、查询参数和片段的 HTTP(S) 地址');}
    if (settings.apiKey !== undefined && typeof settings.apiKey !== 'string') {throw new Error('API Key 必须是文本');}
    const next = {
      ...this.value,
      baseUrl: url.toString().replace(/\/$/, ''),
      model: settings.model.trim()
    };
    let sessionKey = this.sessionKey;
    if (settings.clearKey) {
      next.encryptedKey = undefined;
      sessionKey = '';
    }
    if (settings.apiKey) {
      if (this.vault.isEncryptionAvailable()) {
        next.encryptedKey = this.vault.encryptString(settings.apiKey).toString('base64');
        sessionKey = '';
      } else {
        next.encryptedKey = undefined;
        sessionKey = settings.apiKey;
      }
    }
    await this.persist(next);
    this.sessionKey = sessionKey;
    return this.info();
  }
}
