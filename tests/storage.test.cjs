const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { performance } = require('node:perf_hooks')
const { Worker } = require('node:worker_threads')
const Database = require('better-sqlite3')
const db = require(path.join(process.env.FILEM_TEST_RUNTIME, 'db.js'))
const { scanDirectory } = require(path.join(process.env.FILEM_TEST_RUNTIME, 'scanner.js'))
const { getDatabasePath, getWorkerPath } = require(path.join(process.env.FILEM_TEST_RUNTIME, 'storage-path.js'))

function row(filePath, type = 'game', scanRoot = 'D:\资料') {
  return { filePath, fileName: path.win32.basename(filePath), parentDir: path.win32.dirname(filePath), scanRoot, type }
}

test('local storage integration', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'filem-storage-'))
  const dbPath = path.join(directory, '应用 目录', 'data', 'files.sqlite')
  try {
    await t.test('installed, portable and development paths', () => {
      assert.equal(getDatabasePath({ packaged: true, executablePath: '/installed/FileM.exe', appPath: '/installed/resources/app.asar' }), path.join('/installed', 'data', 'files.sqlite'))
      assert.equal(getDatabasePath({ packaged: true, executablePath: '/temporary/FileM.exe', appPath: '/temporary/resources/app.asar', portableDirectory: '/portable' }), path.join('/portable', 'data', 'files.sqlite'))
      assert.equal(getDatabasePath({ packaged: false, executablePath: '/electron', appPath: '/project' }), path.join('/project', 'data', 'files.sqlite'))
      assert.equal(getWorkerPath(path.join('/resources', 'app.asar', 'out', 'main')), path.join('/resources', 'app.asar.unpacked', 'out', 'main', 'db-worker.js'))
      assert.equal(getWorkerPath('/development'), path.join('/development', 'db-worker.js'))
    })

    await t.test('unpacked worker loads native SQLite with only its packaged dependencies', async () => {
      const resources = path.join(directory, 'resources')
      const unpacked = path.join(resources, 'app.asar.unpacked')
      const workerDirectory = path.join(unpacked, 'out', 'main')
      await fs.mkdir(workerDirectory, { recursive: true })
      await fs.copyFile(path.join(process.env.FILEM_TEST_RUNTIME, 'db-worker.js'), path.join(workerDirectory, 'db-worker.js'))
      for (const name of ['better-sqlite3', 'bindings', 'file-uri-to-path']) {
        await fs.cp(path.dirname(require.resolve(name + '/package.json')), path.join(unpacked, 'node_modules', name), { recursive: true })
      }
      const worker = new Worker(getWorkerPath(path.join(resources, 'app.asar', 'out', 'main')), {
        workerData: { dbPath: path.join(directory, 'packaged', 'files.sqlite') }
      })
      function response() {
        return new Promise((resolve, reject) => {
          const onError = error => { worker.off('message', onMessage); reject(error) }
          const onMessage = message => {
            worker.off('error', onError)
            if (message.error) reject(new Error(message.error))
            else resolve(message)
          }
          worker.once('error', onError)
          worker.once('message', onMessage)
        })
      }
      try {
        assert.equal((await response()).id, 0)
        const info = response()
        worker.postMessage({ id: 1, operation: 'info' })
        assert.equal((await info).result.ready, true)
        const closed = response()
        worker.postMessage({ id: 2, operation: 'close' })
        await closed
      } finally {
        await worker.terminate()
      }
    })

    await t.test('first startup, Unicode, literal symbols and categories', async () => {
      await db.initialize(dbPath)
      assert.deepEqual(await db.getStorageInfo(), { ready: true, dbPath, totalRecords: 0 })
      await db.batchUpsertFiles([
        row('D:\资料\游戏 文件\Game.EXE'),
        row('D:\资料\漫画\第01话_100%.zip', 'manga'),
        row('D:\资料\游戏 文件\ÄBC.exe')
      ])
      assert.equal((await db.searchFiles('GAME.exe', 200, 0, 'game')).total, 1)
      assert.equal((await db.searchFiles('äbc', 200, 0)).total, 1)
      assert.equal((await db.searchFiles('游戏 文件', 200, 0)).total, 2)
      assert.equal((await db.searchFiles('%', 200, 0, 'manga')).total, 1)
      assert.equal((await db.searchFiles('_', 200, 0, 'game')).total, 0)
      assert.equal((await db.searchFiles('第01话', 200, 0, 'game')).total, 0)
      assert.equal((await db.getRecentFiles(20, 'manga')).length, 1)
    })

    await t.test('rescan updates an existing path without duplicates', async () => {
      const before = (await db.searchFiles('Game.EXE', 200, 0)).rows[0]
      await db.batchUpsertFiles([row(before.filePath, 'manga', 'D:\新扫描目录')])
      const after = (await db.searchFiles('Game.EXE', 200, 0)).rows[0]
      assert.equal(after.id, before.id)
      assert.equal(after.type, 'manga')
      assert.equal((await db.getStorageInfo()).totalRecords, 3)
      assert.equal(await db.deleteByRoot('D:\新扫描目录'), 1)
      assert.equal((await db.searchFiles('Game.EXE', 200, 0)).total, 0)
    })

    await t.test('a failing batch rolls back all inserts', async () => {
      const before = (await db.getStorageInfo()).totalRecords
      await assert.rejects(db.batchUpsertFiles([
        row('D:\事务\valid.exe'),
        { ...row('D:\事务\invalid.exe'), type: null }
      ]), /NOT NULL/)
      assert.equal((await db.getStorageInfo()).totalRecords, before)
      assert.equal((await db.searchFiles('valid.exe', 200, 0)).total, 0)
    })

    await t.test('restart preserves data and closes WAL cleanly', async () => {
      await db.close()
      const sqlite = new Database(dbPath)
      assert.equal(sqlite.pragma('journal_mode', { simple: true }), 'wal')
      assert.equal(sqlite.pragma('integrity_check', { simple: true }), 'ok')
      sqlite.close()
      await db.initialize(dbPath)
      assert.equal((await db.getStorageInfo()).totalRecords, 2)
    })

    await t.test('cancel discards the partial batch but keeps committed records', async () => {
      const root = path.join(directory, 'scan')
      await fs.mkdir(path.join(root, '子目录'), { recursive: true })
      for (let start = 0; start < 750; start += 50) {
        await Promise.all(Array.from({ length: 50 }, (_, index) => fs.writeFile(path.join(root, '子目录', '文件 ' + (start + index) + '.txt'), '')))
      }
      const cancel = { cancelled: false }
      const result = await scanDirectory(root, progress => { if (progress.count >= 600) cancel.cancelled = true }, cancel, 'game')
      assert.equal(result.cancelled, true)
      assert.equal(result.totalFiles, 500)
      assert.equal((await db.searchFiles(root, 200, 0)).total, 500)
      const completed = await scanDirectory(root, () => {}, { cancelled: false }, 'game')
      assert.equal(completed.totalFiles, 750)
      assert.equal((await db.searchFiles(root, 200, 0)).total, 750)
      assert.equal(await db.deleteByRoot(root), 750)
    })

    await t.test('100,000 records, stable pagination and main-thread responsiveness', async () => {
      const start = performance.now()
      for (let offset = 0; offset < 100000; offset += 500) {
        await db.batchUpsertFiles(Array.from({ length: 500 }, (_, index) => {
          const number = offset + index
          return row('D:\性能测试\目录' + String(number).padStart(6, '0') + '\同名文件.exe', 'game', 'D:\性能测试')
        }))
      }
      const writeMs = performance.now() - start
      const queryStart = performance.now()
      let ticks = 0
      const timer = setInterval(() => ticks++, 1)
      const first = await db.searchFiles('同名文件', 200, 0, 'game')
      const second = await db.searchFiles('同名文件', 200, 200, 'game')
      const missing = await db.searchFiles('不存在的文件', 200, 0)
      clearInterval(timer)
      const queryMs = performance.now() - queryStart
      assert.equal(first.total, 100000)
      assert.equal(first.rows.length, 200)
      assert.equal(new Set([...first.rows, ...second.rows].map(item => item.id)).size, 400)
      assert.equal(missing.total, 0)
      assert.ok(ticks > 0, 'database work must leave the calling event loop responsive')
      t.diagnostic('100,000 inserts: ' + Math.round(writeMs) + ' ms; 3 queries: ' + Math.round(queryMs) + ' ms; event-loop ticks: ' + ticks)
      assert.equal(await db.deleteByRoot('D:\性能测试'), 100000)
    })

    await t.test('corrupt or unwritable storage reports errors without falling back', async () => {
      await db.close()
      const corruptPath = path.join(directory, 'corrupt.sqlite')
      const contents = Buffer.from('not a SQLite database')
      await fs.writeFile(corruptPath, contents)
      await assert.rejects(db.initialize(corruptPath), /无法打开本地索引/)
      assert.equal((await db.getStorageInfo()).ready, false)
      assert.equal((await db.getStorageInfo()).dbPath, corruptPath)
      await assert.rejects(db.searchFiles('test', 200, 0))
      await db.close()
      assert.deepEqual(await fs.readFile(corruptPath), contents)
      const blocked = path.join(directory, 'blocked')
      await fs.mkdir(blocked)
      if (process.platform !== 'win32') {
        await fs.chmod(blocked, 0o555)
        try {
          await assert.rejects(db.initialize(path.join(blocked, 'files.sqlite')), /无法打开本地索引/)
          assert.equal((await db.getStorageInfo()).ready, false)
        } finally {
          await db.close()
          await fs.chmod(blocked, 0o755)
        }
      } else {
        const file = path.join(blocked, 'not-a-directory')
        await fs.writeFile(file, '')
        await assert.rejects(db.initialize(path.join(file, 'files.sqlite')), /无法打开本地索引/)
        await db.close()
      }
    })
  } finally {
    await db.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})
