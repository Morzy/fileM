const { spawnSync } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const ts = require('typescript')
const runtimeDirectory = fs.mkdtempSync(path.join(__dirname,'../out/main/library-tests-'))
for (const name of ['storage','storage-path','library-service','directory-transfer','config','llm','metadata','storage-types','validation','jsonl-store','storage-engine','index-policy']) {
  const source = fs.readFileSync(path.join(__dirname,'../electron',name + '.ts'),'utf8')
  const compiled = ts.transpileModule(source,{ compilerOptions:{ module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true } })
  fs.writeFileSync(path.join(runtimeDirectory,name + '.js'),compiled.outputText)
}
for (const name of fs.readdirSync(path.join(__dirname,'../out/main'))) if (name.endsWith('.js') && name !== 'main.js') fs.copyFileSync(path.join(__dirname,'../out/main',name),path.join(runtimeDirectory,name))
const result = spawnSync(process.execPath,['--test',path.join(__dirname,'../tests/storage.test.cjs'),path.join(__dirname,'../tests/jsonl-store.test.cjs'),path.join(__dirname,'../tests/llm.test.cjs')],{ stdio:'inherit',env:{ ...process.env,FILEM_TEST_RUNTIME:runtimeDirectory } })
fs.rmSync(runtimeDirectory,{ recursive:true,force:true })
if (result.error) throw result.error
process.exit(result.status ?? 1)
