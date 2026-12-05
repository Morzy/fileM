import path from 'node:path'

export function getWorkerPath(directory: string): string {
  // Workers and their native dependencies run outside Electron's ASAR archive.
  return path.join(directory, 'db-worker.js').replace(
    path.sep + 'app.asar' + path.sep,
    path.sep + 'app.asar.unpacked' + path.sep
  )
}

export function getDatabasePath(options: {
  packaged: boolean
  executablePath: string
  appPath: string
  portableDirectory?: string
}): string {
  const directory = options.packaged
    ? options.portableDirectory || path.dirname(options.executablePath)
    : options.appPath
  return path.join(directory, 'data', 'files.sqlite')
}
