const { spawnSync } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const ts = require('typescript')
// Run against Electron's Node ABI, with the production-built database worker.
const runtimeDirectory = fs.mkdtempSync(path.join(__dirname, '../out/main/storage-tests-'))
for (const name of ['db', 'scanner', 'storage-path']) {
  const source = fs.readFileSync(path.join(__dirname, '../electron', name + '.ts'), 'utf8')
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  })
  fs.writeFileSync(path.join(runtimeDirectory, name + '.js'), compiled.outputText)
}
fs.copyFileSync(path.join(__dirname, '../out/main/db-worker.js'), path.join(runtimeDirectory, 'db-worker.js'))
const result = spawnSync(require('electron'), [
  '--test',
  path.join(__dirname, '../tests/storage.test.cjs')
], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FILEM_TEST_RUNTIME: runtimeDirectory }
})
fs.rmSync(runtimeDirectory, { recursive: true, force: true })
if (result.error) throw result.error
process.exit(result.status ?? 1)
