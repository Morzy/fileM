const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')
const assert = require('node:assert/strict')
if (!process.env.FILEM_UI_SMOKE_CHILD) {
  const { spawnSync } = require('node:child_process')
  const env={ ...process.env,FILEM_UI_SMOKE_CHILD:'1' }; delete env.ELECTRON_RUN_AS_NODE
  const result=spawnSync(require('electron'),[__filename],{ stdio:'inherit',env })
  if (result.error) throw result.error
  process.exit(result.status ?? 1)
}
const { app,BrowserWindow,dialog,shell } = require('electron')
let directory,exitCode=1,exitRequested=false
function requestQuit() { if (!exitRequested) { exitRequested=true; app.quit() } }
// 验证文件归档、文件夹原地索引，以及手动名称记录的添加、搜索和删除。
async function main() {
  // 创建隔离的应用目录并记录打开、定位的实际路径。
  directory=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'filem-ui-')))
  app.setPath('userData',path.join(directory,'profile'))
  app.getAppPath=() => directory
  const errors=[], opened=[],located=[]
  shell.openPath=async p => { opened.push(p); return '' }
  shell.showItemInFolder=p => located.push(p)
  shell.trashItem=p => fs.rename(p,path.join(directory,'recycled-'+path.basename(p)))
  let fileSelection=[]
  dialog.showOpenDialog=async () => ({ canceled:false,filePaths:fileSelection })
  let window
  const loaded=new Promise(resolve => app.once('browser-window-created',(_,w) => {
    window=w; w.hide()
    w.webContents.on('console-message',(_,level,message) => { if (level>=3) errors.push(message) })
    w.webContents.once('did-finish-load',resolve)
  }))
  require(path.join(__dirname,'../out/main/main.js'))
  const timeout=setTimeout(() => { process.stderr.write('UI smoke timed out\n'); app.exit(1) },25000)
  // 等待应用窗口加载，再验证用户可见的导入和搜索操作。
  try {
    await loaded
    const execute=async code => { try { return await window.webContents.executeJavaScript(code,true) } catch (e) { throw new Error(e.message+'; expression: '+code+'; console: '+errors.join('; ')) } }
    async function waitFor(code) {
      const start=Date.now()
      while (!await execute(code)) { if (Date.now()-start>7000) throw new Error('Timed out: '+code); await new Promise(resolve => setTimeout(resolve,30)) }
    }
    const click=text => execute('Array.from(document.querySelectorAll("button")).find(b => b.textContent.trim()==='+JSON.stringify(text)+')?.click()')
    const input=(selector,value) => execute('(()=>{const e=document.querySelector('+JSON.stringify(selector)+');if(!e)throw new Error("Missing input");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(e,'+JSON.stringify(value)+');e.dispatchEvent(new Event("input",{bubbles:true}));})()')
    await waitFor('document.body.textContent.includes("建立你的第一个资料库")')
    const root1=path.join(directory,'资料库一'),root2=path.join(directory,'资料库二'); await fs.mkdir(root1);await fs.mkdir(root2)
    await click('设置资料库根目录'); await input('.modal input',root1); await input('.modal label:nth-of-type(2) input','资料库一'); await click('登记并使用')
    await waitFor('document.querySelector(".library-selector select")?.value === "1" && !document.querySelector(".modal")')
    const src=path.join(directory,'样例.mp4');await fs.writeFile(src,'模拟视频');fileSelection=[src]
    await click('＋ 导入文件');await waitFor('document.querySelector(".queue-editor h3")?.textContent === "样例.mp4"');assert.equal(await execute('!!document.querySelector("button[role=switch][aria-label=跳过图片索引]")'),false)
    await input('.queue-editor .metadata-form label:nth-of-type(1) input','界面导入标题'); await input('.queue-editor .metadata-form label:nth-of-type(2) input','A')
    await click('确认并归档');await waitFor('document.querySelector(".queue-editor")?.textContent.includes("已归档")');await click('收起')
    await waitFor('document.querySelector("tbody tr")?.textContent.includes("界面导入标题")')
    await execute('document.querySelector("tbody tr").dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))')
    await new Promise(resolve => setTimeout(resolve,60)); assert.equal(opened.at(-1),path.join(root1,'视频','样例.mp4'))
    await execute('document.querySelector("tbody tr").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:300,clientY:250}))')
    assert.equal(await execute('document.querySelectorAll("[role=menuitem]").length'),6)
    await click('在资源管理器 / Finder 中定位');await new Promise(resolve => setTimeout(resolve,60));assert.equal(located.at(-1),path.join(root1,'视频','样例.mp4'))
    const l2=await execute('window.electronAPI.createLibrary('+JSON.stringify(root2)+',"资料库二")')
    const snapshot=await execute('window.electronAPI.snapshot()'), category=snapshot.categories.find(c => c.libraryId===l2.id && c.name==='视频')
    const src2=path.join(directory,'第二库.mp4');await fs.writeFile(src2,'第二个模拟视频')
    await execute('window.electronAPI.importFile(crypto.randomUUID(),'+l2.id+','+JSON.stringify(src2)+','+category.id+','+JSON.stringify({ title:'第二库标题',company:'A',password:'',tags:[],description:'',rawText:'',extra:{} })+')')
    await click('刷新');await waitFor('document.querySelectorAll("tbody tr").length === 2')
    assert.equal(await execute('document.querySelector("select[aria-label=搜索资料库范围]").value'),'all')
    await execute('(()=>{const e=document.querySelector("select[aria-label=公司筛选]");e.value="A";e.dispatchEvent(new Event("change",{bubbles:true}));})()')
    await waitFor('document.querySelectorAll("tbody tr").length === 2 && document.querySelector("select[aria-label=公司筛选]").value === "A"')
    await input('.search-input','第二库标题');await waitFor('document.querySelectorAll("tbody tr").length === 1 && document.querySelector("tbody tr").textContent.includes("第二库标题")')
    await execute('document.querySelector("tbody tr").click()');await waitFor('document.querySelector(".detail-heading h2").textContent === "第二库标题"')
    await input('.detail-pane .metadata-form label:nth-of-type(2) input','B');await click('保存信息');await waitFor('document.querySelectorAll("tbody tr").length === 0')
    const invalid=await execute('(()=>{const e=document.querySelector(".detail-pane .metadata-form textarea.code");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(e,"invalid JSON");e.dispatchEvent(new Event("input",{bubbles:true}));return true;})()')
    assert.ok(invalid);await click('保存信息');await waitFor('document.querySelector(".global-error")?.textContent.includes("JSON")')
    const asset=await execute('window.electronAPI.search({term:"第二库标题"})');assert.equal(asset.rows[0].company,'B');assert.deepEqual(asset.rows[0].extra,{})
    // 检查文件夹导入提示、原路径打开、内部搜索及索引刷新。
    const folder=path.join(directory,'A公司文档');await fs.mkdir(path.join(folder,'附件'),{ recursive:true });await fs.writeFile(path.join(folder,'附件','内部唯一文件.txt'),'文件夹内内容');await fs.writeFile(path.join(folder,'附件','UI_SKIP_IMAGE_0830.JPG'),'photo bytes');fileSelection=[folder];
    await click('导入文件夹');await waitFor('document.querySelector(".queue-editor h3")?.textContent === "A公司文档"');
    assert.ok(await execute('document.querySelector(".queue-editor").textContent.includes("容量将在确认导入后统计")'));
    assert.equal(await execute('document.querySelector("button[role=switch][aria-label=跳过图片索引]").getAttribute("aria-checked")'),'false');
    for (const state of ['true','false','true']) { await execute('document.querySelector("button[role=switch][aria-label=跳过图片索引]").click()');await waitFor('document.querySelector("button[role=switch][aria-label=跳过图片索引]").getAttribute("aria-checked") === '+JSON.stringify(state)); }
    const documentCategory=snapshot.categories.find(c => c.libraryId===l2.id && c.name==='文档');
    await execute('(()=>{const e=document.querySelector(".queue-editor select");e.value="'+documentCategory.id+'";e.dispatchEvent(new Event("change",{bubbles:true}));})()');
    await input('.queue-editor .metadata-form label:nth-of-type(1) input','A公司文档文件夹');await input('.queue-editor .metadata-form label:nth-of-type(2) input','目录公司A');await click('确认并索引');await waitFor('document.querySelector(".queue-editor")?.textContent.includes("已索引")');await click('收起');
    await input('.search-input','');await execute('(()=>{const e=document.querySelector("select[aria-label=公司筛选]");e.value="目录公司A";e.dispatchEvent(new Event("change",{bubbles:true}));})()');
    await waitFor('document.querySelectorAll("tbody tr").length === 1 && document.querySelector("tbody tr").textContent.includes("文件夹")');
    await execute('document.querySelector("tbody tr").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:350,clientY:250}))');await execute('Array.from(document.querySelectorAll("[role=menuitem]")).find(b => b.textContent === "打开文件夹").click()');await waitFor('!document.querySelector(".context-menu")');await new Promise(resolve => setTimeout(resolve,60));
    const folderTarget=await fs.realpath(folder);assert.equal(await fs.stat(path.join(root2,'文档','A公司文档')).catch(
      // 原地索引不应在资料库中创建搬运副本。
      () => {
        // 没有目标目录才符合预期。
        return undefined;
      }),undefined);assert.equal(opened.at(-1),folderTarget);assert.ok((await fs.stat(folderTarget)).isDirectory());assert.equal(await fs.readFile(path.join(folderTarget,'附件','内部唯一文件.txt'),'utf8'),'文件夹内内容');
    const folderResults=await execute('window.electronAPI.search({company:"目录公司A"})');assert.equal(folderResults.total,1);assert.equal(folderResults.rows[0].kind,'directory');assert.equal(folderResults.rows[0].skipImageIndex,true);assert.equal((await execute('window.electronAPI.search({term:"UI_SKIP_IMAGE_0830"})')).total,0);assert.equal(await fs.readFile(path.join(folderTarget,'附件','UI_SKIP_IMAGE_0830.JPG'),'utf8'),'photo bytes');const nestedHits=await execute('window.electronAPI.search({term:"内部唯一文件"})');assert.equal(nestedHits.total,1);assert.equal(nestedHits.rows[0].matchedFiles[0].relativePath,'附件/内部唯一文件.txt');
    await input('.search-input','内部唯一文件');await waitFor('document.querySelector(".file-match-preview")?.textContent.includes("附件/内部唯一文件.txt")');
    await click('查看命中文件');await waitFor('document.querySelector(".indexed-file-row code")?.textContent === "附件/内部唯一文件.txt"');await click('打开文件');await new Promise(resolve => setTimeout(resolve,60));assert.equal(opened.at(-1),path.join(folderTarget,'附件','内部唯一文件.txt'));
    await click('定位文件');await new Promise(resolve => setTimeout(resolve,60));assert.equal(located.at(-1),path.join(folderTarget,'附件','内部唯一文件.txt'));await click('关闭');
    await execute('document.querySelector("tbody tr").click()');await waitFor('document.querySelector(".detail-file-match code")?.textContent === "附件/内部唯一文件.txt"');
    await fs.rename(path.join(folderTarget,'附件','内部唯一文件.txt'),path.join(folderTarget,'附件','改名后的文件.txt'));await fs.writeFile(path.join(folderTarget,'附件','新来的文件.txt'),'新增文件内容');await fs.writeFile(path.join(folderTarget,'附件','UI_SKIP_NEW_0830.png'),'new photo');
    await click('重新扫描');await waitFor('document.querySelectorAll("tbody tr").length === 0');await input('.search-input','新来的文件');await waitFor('document.querySelector(".file-match-preview")?.textContent.includes("附件/新来的文件.txt")');
    await execute('document.querySelector("tbody tr").click()');await waitFor('document.querySelector(".detail-file-match code")?.textContent === "附件/新来的文件.txt"');
    assert.equal((await execute('window.electronAPI.search({term:"UI_SKIP_NEW_0830"})')).total,0);assert.equal(await fs.readFile(path.join(folderTarget,'附件','UI_SKIP_NEW_0830.png'),'utf8'),'new photo');
    const refreshed=await execute('window.electronAPI.search({term:"改名后的文件"})');assert.equal(refreshed.total,1);assert.equal((await execute('window.electronAPI.search({term:"内部唯一文件"})')).total,0);
    await input('.search-input','^新来的.*\\.txt$');await execute('document.querySelector("input[aria-label=正则搜索]").click()');
    await waitFor('document.querySelector("input[aria-label=正则搜索]").checked && document.querySelector(".file-match-preview")?.textContent.includes("附件/新来的文件.txt")');
    await click('查看命中文件');await waitFor('document.querySelector(".indexed-files-panel .checkbox input")?.checked && document.querySelector(".indexed-file-row code")?.textContent === "附件/新来的文件.txt"');await click('关闭');
    await input('.search-input','[');await waitFor('document.querySelector(".global-error")?.textContent.includes("正则表达式无效")');await input('.search-input','新来的.*');await waitFor('!document.querySelector(".global-error") && document.querySelector(".file-match-preview")?.textContent.includes("附件/新来的文件.txt")');
    const secondAlbum=path.join(directory,'默认图片相册');await fs.mkdir(secondAlbum);await fs.writeFile(path.join(secondAlbum,'UI_DEFAULT_IMAGE_0830.webp'),'default photo');fileSelection=[secondAlbum];await click('导入文件夹');await waitFor('document.querySelector(".queue-editor h3")?.textContent === "默认图片相册"');assert.equal(await execute('document.querySelector("button[role=switch][aria-label=跳过图片索引]").getAttribute("aria-checked")'),'false');await click('确认并索引');await waitFor('document.querySelector(".queue-editor")?.textContent.includes("已索引")');await click('收起');assert.equal((await execute('window.electronAPI.search({term:"UI_DEFAULT_IMAGE_0830"})')).total,1);
    // 从内部文件列表直接重新扫描，新增文件立即出现在同一列表中。
    await execute('document.querySelector("tbody tr").click()');await execute('document.querySelector(".detail-pane .folder-index-controls > .row button").click()');await waitFor('!!document.querySelector(".indexed-files-panel")');
    await input('input[aria-label=搜索文件夹内文件]','');
    await fs.writeFile(path.join(folderTarget,'附件','列表中新增文件.txt'),'new list entry');
    await execute('Array.from(document.querySelectorAll(".indexed-files-panel button")).find(b => b.textContent === "重新扫描").click()');
    await waitFor('Array.from(document.querySelectorAll(".indexed-file-row strong")).some(e => e.textContent === "列表中新增文件.txt")');await click('关闭');
    // 验证添加记录不打开文件选择器，并在搜索详情中隐藏全部文件操作。
    const beforeOpened=opened.length,beforeLocated=located.length;
    await click('添加记录');await waitFor('document.querySelector("#add-record-title")?.textContent === "添加记录"');
    assert.equal(await execute('Array.from(document.querySelectorAll(".modal button")).find(b => b.textContent.trim() === "保存记录").disabled'),true);
    await input('.modal input','界面历史文件记录.zip');await click('保存记录');
    await waitFor('!document.querySelector("#add-record-title") && document.querySelector("tbody tr")?.textContent.includes("界面历史文件记录.zip")');
    assert.equal(await execute('document.querySelector(".detail-heading")?.textContent.includes("仅记录 · 仅供搜索")'),true);
    assert.equal(await execute('document.querySelectorAll(".detail-pane button").length'),1);
    assert.equal(await execute('document.querySelector(".detail-pane button").textContent.trim()'),'删除记录');
    await execute('document.querySelector("tbody tr").dispatchEvent(new MouseEvent("dblclick",{bubbles:true}));document.querySelector("tbody tr").dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"Enter"}));document.querySelector("tbody tr").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:300,clientY:250}));');
    assert.equal(await execute('!!document.querySelector(".context-menu")'),false);
    const recordResults=await execute('window.electronAPI.search({term:"界面历史文件记录.zip"})');
    assert.equal(recordResults.total,1);assert.equal(recordResults.rows[0].storageMode,'record');assert.equal(recordResults.rows[0].sourcePath,'');
    assert.equal(opened.length,beforeOpened);assert.equal(located.length,beforeLocated);
    assert.equal(await fs.stat(path.join(root2,'其他','界面历史文件记录.zip')).catch(
      // 纯记录不应在资料库中创建对应文件。
      () => {
        // 实际文件不存在才符合记录行为。
        return undefined;
      }),undefined);
    // 取消删除保留记录，确认删除后搜索结果及详情均清空。
    await click('删除记录');await waitFor('document.querySelector(".modal h2")?.textContent === "删除记录"');
    assert.equal(await execute('document.querySelector(".modal").textContent.includes("不操作任何实际文件或文件夹")'),true);
    await click('取消');await waitFor('!document.querySelector(".modal")');
    assert.equal((await execute('window.electronAPI.search({term:"界面历史文件记录.zip"})')).total,1);
    await click('删除记录');await click('确认删除记录');
    await waitFor('!document.querySelector(".modal") && !document.querySelector(".detail-heading") && document.querySelectorAll("tbody tr").length === 0');
    assert.equal((await execute('window.electronAPI.search({term:"界面历史文件记录.zip",includeDeleted:true})')).total,0);
    assert.equal(opened.length,beforeOpened);assert.equal(located.length,beforeLocated);
    const image=await window.webContents.capturePage();const screenshot=path.join(os.tmpdir(),'filem-ui-smoke.png');await fs.writeFile(screenshot,image.toPNG());process.stdout.write('UI screenshot: '+screenshot+'\n')
    assert.deepEqual(errors,[])
    process.stdout.write('UI smoke passed: create, import, double click, context menu, cross-library/company search, metadata save, invalid JSON preservation, in-place folder indexing, nested-file search/open/locate, explicit index refresh, regex controls, per-folder image-index toggles and search-only filename records\n')
    exitCode=0
  // 无论断言是否成功，都关闭测试窗口并清理超时计时器。
  } finally { clearTimeout(timeout); if (window && !window.isDestroyed()) window.destroy(); requestQuit() }
}
main().catch(error => { process.stderr.write(error.stack+'\n'); requestQuit() })
app.on('will-quit',() => { if (directory) require('node:fs').rmSync(directory,{ recursive:true,force:true }); app.exit(exitCode) })
