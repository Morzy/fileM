import path from 'node:path';
// Classify by filename extension. This policy affects search indexes, never file transfers.
const imageExtensions = new Set(['.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.apng', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.heif', '.avif', '.jxl', '.svg', '.ico', '.dng', '.cr2', '.cr3', '.nef', '.arw', '.orf', '.rw2', '.raf', '.pef', '.srw']);
export function isImageFile(relativePath: string): boolean {
  return imageExtensions.has(path.extname(relativePath).toLowerCase());
}
