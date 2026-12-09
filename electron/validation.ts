import { emptyMetadata, type Metadata } from './storage-types';
export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function filename(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value === '.' || value === '..' || /[<>:"/\\|?*\x00-\x1f]/.test(value) || /[. ]$/.test(value) || /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(value) || Buffer.byteLength(value) > 240) {
    throw new Error('名称不符合 Windows 文件名规则，不能包含路径、保留名称、尾随空格或句点');
  }
  return value;
}
export function positiveId(value: unknown): number {
  if (!Number.isSafeInteger(value) || value as number <= 0) {throw new Error('无效的记录 ID');}
  return value as number;
}
export function metadata(value: unknown): Metadata {
  if (!object(value)) {throw new Error('信息必须是对象');}
  const result = emptyMetadata();
  for (const key of ['title', 'company', 'password', 'description', 'rawText'] as const) {
    if (typeof value[key] !== 'string') {throw new Error(key + ' 必须是文本');}
    result[key] = value[key];
  }
  if (!Array.isArray(value.tags) || !value.tags.every(t => typeof t === 'string')) {throw new Error('标签必须是文本数组');}
  if (!object(value.extra)) {throw new Error('扩展信息必须是 JSON 对象');}
  result.tags = value.tags as string[];
  result.extra = JSON.parse(JSON.stringify(value.extra));
  if (JSON.stringify(result).length > 2_000_000) {throw new Error('信息超过 2 MB，请缩短后重试');}
  return result;
}
