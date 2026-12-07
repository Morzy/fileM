import path from 'node:path';
export function getWorkerPath(directory: string, name = 'storage-worker.js'): string {
  // Node worker scripts run outside Electron's ASAR archive.
  return path.join(directory, name).replace(path.sep + 'app.asar' + path.sep, path.sep + 'app.asar.unpacked' + path.sep);
}
export function getDataPath(options: {
  packaged: boolean;
  executablePath: string;
  appPath: string;
  portableDirectory?: string;
}): string {
  const directory = options.packaged ? options.portableDirectory || path.dirname(options.executablePath) : options.appPath;
  return path.join(directory, 'data', 'records.jsonl');
}
