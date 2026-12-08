"use strict";
const node_worker_threads = require("node:worker_threads");
const node_fs = require("node:fs");
const path = require("node:path");
const node_crypto = require("node:crypto");
const validation = require("./validation-BdUuI79i.js");
const recordTypes = ["library", "category", "asset", "file", "task", "task-entry", "legacy"];
const initialCounters = () => ({
  library: 0,
  category: 0,
  asset: 0,
  file: 0,
  legacy: 0
});
function validCounters(value) {
  return validation.object(value) && Object.keys(initialCounters()).every((k) => Number.isSafeInteger(value[k]) && Number(value[k]) >= 0);
}
function validateChange(value) {
  if (!validation.object(value) || !recordTypes.includes(value.type) || !(typeof value.id === "string" && value.id.length > 0 || Number.isSafeInteger(value.id) && Number(value.id) > 0) || value.delete !== true && !validation.object(value.data)) throw new Error("JSONL 记录格式错误");
  if ((value.type === "task" || value.type === "task-entry") !== (typeof value.id === "string")) throw new Error("JSONL 记录 ID 类型错误");
}
function checksum(value) {
  return node_crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
async function syncDirectory(directory) {
  let handle;
  try {
    handle = await node_fs.promises.open(directory, "r");
    await handle.sync();
  } catch (e) {
    if (process.platform !== "win32" || !["EPERM", "EACCES", "EISDIR", "EINVAL", "ENOTSUP"].includes(e.code || "")) throw e;
  } finally {
    await handle?.close();
  }
}
async function lines(file, visit, allowFinalLine) {
  let pieces = [], length = 0, offset = 0, completeBytes = 0, line = 0;
  const decode = (buffer) => new TextDecoder("utf-8", {
    fatal: true
  }).decode(buffer).replace(/\r$/, "");
  for await (const raw of node_fs.createReadStream(file)) {
    const chunk = raw;
    let start = 0;
    while (true) {
      const end = chunk.indexOf(10, start);
      if (end < 0) break;
      const part = chunk.subarray(start, end);
      pieces.push(part);
      length += part.length;
      visit(decode(Buffer.concat(pieces, length)), ++line);
      pieces = [];
      length = 0;
      start = end + 1;
      completeBytes = offset + start;
    }
    const tail = chunk.subarray(start);
    if (tail.length) {
      pieces.push(tail);
      length += tail.length;
    }
    offset += chunk.length;
  }
  if (length && allowFinalLine) {
    visit(decode(Buffer.concat(pieces, length)), ++line);
    completeBytes = offset;
    length = 0;
  }
  return {
    completeBytes,
    tailBytes: length
  };
}
class JsonlStore {
  constructor(dataPath) {
    this.dataPath = dataPath;
    this.journalPath = path.join(path.dirname(dataPath), "journal.jsonl");
    this.lockPath = path.join(path.dirname(dataPath), ".storage.lock");
  }
  records = new Map(recordTypes.map((t) => [t, /* @__PURE__ */ new Map()]));
  counters = initialCounters();
  sequence = 0;
  // 事务日志 journal.jsonl 的路径，保存增量变更，供启动时恢复快照之后的数据。
  journalPath;
  // 数据目录中 .storage.lock 的路径，用于防止多个 FileM 实例同时使用同一份存储。
  lockPath;
  // 当前存储实例的唯一标识，写入锁文件，并在释放锁时确认锁仍属于本实例。
  owner = node_crypto.randomUUID();
  // 获取锁时记录的文件信息，通过设备号和 inode 确认锁文件未被替换，避免误删其他实例的锁。
  lockIdentity;
  // 已打开的事务日志文件句柄，用于追加事务、同步到磁盘和清空日志；未初始化或关闭后为空。
  journal;
  // 串行操作队列的尾部 Promise，让事务提交和快照压缩依次执行，并供关闭存储时等待。
  pending = Promise.resolve();
  // 日志写入或同步失败后的错误信息；非空时阻止后续提交和压缩，等待重启恢复。
  failure = "";
  // 标记存储是否已关闭，防止关闭后再次初始化、提交事务或压缩快照。
  closed = false;
  assertHealthy() {
    if (this.failure) throw new Error(this.failure);
    if (this.closed || !this.journal) throw new Error("JSONL 存储未就绪");
  }
  get(type, id) {
    return this.records.get(type).get(String(id));
  }
  values(type) {
    return Array.from(this.records.get(type).values());
  }
  serialize(work) {
    const result = this.pending.then(work);
    this.pending = result.then(() => {
    }, () => {
    });
    return result;
  }
  async acquireLock() {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const handle = await node_fs.promises.open(this.lockPath, "wx", 384);
        try {
          this.lockIdentity = await handle.stat();
          await handle.writeFile(JSON.stringify({
            pid: process.pid,
            owner: this.owner
          }));
          await handle.sync();
        } finally {
          await handle.close();
        }
        return;
      } catch (e) {
        if (this.lockIdentity) {
          const identity = this.lockIdentity;
          this.lockIdentity = void 0;
          const current = await node_fs.promises.lstat(this.lockPath).catch(() => void 0);
          if (current && identity.dev === current.dev && identity.ino === current.ino) await node_fs.promises.unlink(this.lockPath).catch(() => {
          });
        }
        if (e.code !== "EEXIST") throw e;
        const before = await node_fs.promises.lstat(this.lockPath), text = await node_fs.promises.readFile(this.lockPath, "utf8");
        let lock;
        try {
          lock = JSON.parse(text);
        } catch {
          throw new Error("存储锁文件损坏，请退出所有 FileM 实例后检查 .storage.lock");
        }
        if (!validation.object(lock) || !Number.isSafeInteger(lock.pid) || Number(lock.pid) <= 0 || typeof lock.owner !== "string") throw new Error("存储锁格式错误");
        let alive = true;
        try {
          process.kill(Number(lock.pid), 0);
        } catch (error) {
          if (error.code === "ESRCH") alive = false;
        }
        if (alive) throw new Error("此 JSONL 数据目录已被另一个 FileM 实例使用");
        const after = await node_fs.promises.lstat(this.lockPath);
        if (before.dev !== after.dev || before.ino !== after.ino || await node_fs.promises.readFile(this.lockPath, "utf8") !== text) continue;
        await node_fs.promises.unlink(this.lockPath);
      }
    }
    throw new Error("无法取得 JSONL 存储锁");
  }
  async releaseLock() {
    if (!this.lockIdentity) return;
    const identity = this.lockIdentity;
    this.lockIdentity = void 0;
    try {
      const current = await node_fs.promises.lstat(this.lockPath), lock = JSON.parse(await node_fs.promises.readFile(this.lockPath, "utf8"));
      if (identity.dev === current.dev && identity.ino === current.ino && lock.owner === this.owner) await node_fs.promises.unlink(this.lockPath);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  async load() {
    if (this.journal || this.closed) throw new Error("JSONL 存储已初始化或关闭");
    await node_fs.promises.mkdir(path.dirname(this.dataPath), {
      recursive: true
    });
    await this.acquireLock();
    try {
      let exists = true;
      try {
        await node_fs.promises.stat(this.dataPath);
      } catch (e) {
        if (e.code === "ENOENT") exists = false;
        else throw e;
      }
      if (!exists) {
        const oldJournal = await node_fs.promises.stat(this.journalPath).catch((e) => {
          if (e.code === "ENOENT") return void 0;
          throw e;
        });
        if (oldJournal?.size) throw new Error("JSONL 快照缺失，保留现有日志，请检查数据目录");
        await this.writeSnapshot();
      }
      let header;
      await lines(this.dataPath, (text, line) => {
        if (!text.trim()) return;
        try {
          const row = JSON.parse(text);
          if (!header) {
            if (!validation.object(row) || row.type !== "header" || row.version !== 1 || !Number.isSafeInteger(row.sequence) || Number(row.sequence) < 0 || !validCounters(row.counters)) throw new Error("快照版本或头记录无效");
            header = row;
            this.sequence = header.sequence;
            this.counters = {
              ...header.counters
            };
            return;
          }
          validateChange(row);
          if (row.delete) throw new Error("快照不能包含删除操作");
          if (this.records.get(row.type).has(String(row.id))) throw new Error("快照存在重复记录 ID");
          this.records.get(row.type).set(String(row.id), row.data);
        } catch (e) {
          throw new Error(this.dataPath + " 第 " + line + " 行：" + e.message);
        }
      }, true);
      if (!header) throw new Error("JSONL 快照为空或缺少头记录");
      this.journal = await node_fs.promises.open(this.journalPath, "a+", 384);
      let journalSequence;
      const result = await lines(this.journalPath, (text, line) => {
        try {
          const tx = JSON.parse(text);
          if (!validation.object(tx) || !Number.isSafeInteger(tx.sequence) || Number(tx.sequence) <= 0 || !validCounters(tx.counters) || !Array.isArray(tx.changes) || typeof tx.checksum !== "string") throw new Error("事务记录格式错误");
          for (const change of tx.changes) validateChange(change);
          const body = {
            sequence: tx.sequence,
            counters: tx.counters,
            changes: tx.changes
          };
          if (checksum(body) !== tx.checksum) throw new Error("事务校验失败");
          if (journalSequence !== void 0 && body.sequence !== journalSequence + 1) throw new Error("事务序号不连续");
          journalSequence = body.sequence;
          if (body.sequence <= this.sequence) return;
          if (body.sequence !== this.sequence + 1) throw new Error("快照与日志序号不连续");
          if (Object.keys(this.counters).some((k) => body.counters[k] < this.counters[k])) throw new Error("事务 ID 计数器倒退");
          this.apply(body.changes, body.counters, body.sequence);
        } catch (e) {
          throw new Error(this.journalPath + " 第 " + line + " 行：" + e.message);
        }
      }, false);
      if (result.tailBytes) {
        await this.journal.truncate(result.completeBytes);
        await this.journal.sync();
      }
    } catch (e) {
      await this.journal?.close();
      this.journal = void 0;
      await this.releaseLock();
      throw e;
    }
  }
  apply(changes, counters, sequence) {
    for (const change of changes) {
      if (change.delete) this.records.get(change.type).delete(String(change.id));
      else this.records.get(change.type).set(String(change.id), change.data);
    }
    this.counters = {
      ...counters
    };
    this.sequence = sequence;
  }
  async commit(changes, counters = this.counters) {
    return this.serialize(async () => {
      this.assertHealthy();
      if (!validCounters(counters) || Object.keys(this.counters).some((k) => counters[k] < this.counters[k])) throw new Error("JSONL ID 计数器无效");
      const seen = /* @__PURE__ */ new Set();
      for (const change of changes) {
        validateChange(change);
        const key = change.type + ":" + change.id;
        if (seen.has(key)) throw new Error("事务存在重复记录");
        seen.add(key);
      }
      const body = {
        sequence: this.sequence + 1,
        counters: {
          ...counters
        },
        changes
      };
      const frame = JSON.stringify({
        ...body,
        checksum: checksum(body)
      }) + "\n";
      try {
        await this.journal.appendFile(frame, "utf8");
        await this.journal.sync();
      } catch (e) {
        this.failure = "JSONL 写入失败，停止存储操作并保留文件，请重启后恢复：" + e.message;
        throw new Error(this.failure);
      }
      this.apply(changes, counters, body.sequence);
    });
  }
  async writeSnapshot() {
    const temporary = this.dataPath + "." + node_crypto.randomUUID() + ".tmp";
    try {
      const handle = await node_fs.promises.open(temporary, "wx", 384);
      try {
        const header = {
          type: "header",
          version: 1,
          sequence: this.sequence,
          counters: this.counters
        };
        let buffer = JSON.stringify(header) + "\n";
        for (const type of recordTypes) for (const [id, data] of this.records.get(type)) {
          buffer += JSON.stringify({
            type,
            id: type === "task" || type === "task-entry" ? id : Number(id),
            data
          }) + "\n";
          if (buffer.length >= 256 * 1024) {
            await handle.writeFile(buffer, "utf8");
            buffer = "";
          }
        }
        if (buffer) await handle.writeFile(buffer, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await node_fs.promises.rename(temporary, this.dataPath);
      await syncDirectory(path.dirname(this.dataPath));
    } catch (e) {
      await node_fs.promises.unlink(temporary).catch(() => {
      });
      throw e;
    }
  }
  async compact() {
    return this.serialize(async () => {
      this.assertHealthy();
      await this.writeSnapshot();
      await this.journal.truncate(0);
      await this.journal.sync();
    });
  }
  async close(compact = true) {
    await this.pending;
    try {
      if (compact && this.journal && !this.failure) await this.compact();
    } finally {
      this.closed = true;
      await this.journal?.close();
      this.journal = void 0;
      await this.releaseLock();
    }
  }
}
const imageExtensions = /* @__PURE__ */ new Set([".jpg", ".jpeg", ".jpe", ".jfif", ".png", ".apng", ".gif", ".webp", ".bmp", ".tif", ".tiff", ".heic", ".heif", ".avif", ".jxl", ".svg", ".ico", ".dng", ".cr2", ".cr3", ".nef", ".arw", ".orf", ".rw2", ".raf", ".pef", ".srw"]);
function isImageFile(relativePath) {
  return imageExtensions.has(path.extname(relativePath).toLowerCase());
}
const terminal = /* @__PURE__ */ new Set(["done", "cancelled", "failed"]);
const stages = /* @__PURE__ */ new Set(["planned", "target-created", "ready", "committed", "pending-cleanup", "done", "failed", "cancelled", "needs-review"]);
const normalized = (p) => process.platform === "win32" ? p.toLowerCase() : p;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const entryId = (taskId, relativePath) => JSON.stringify([taskId, relativePath]);
function relativeFile(p) {
  if (typeof p !== "string" || path.isAbsolute(p) || p.split("/").some((s) => !s || s === "." || s === ".." || s.includes("\0"))) throw new Error("无效的内部文件路径");
}
function validEntry(entry) {
  relativeFile(entry.relativePath);
  if (!["file", "directory"].includes(entry.kind) || !validation.object(entry.sourceIdentity) || !Number.isSafeInteger(entry.sourceIdentity.size) || entry.sourceIdentity.size < 0 || !Number.isFinite(entry.sourceIdentity.dev) || !Number.isFinite(entry.sourceIdentity.ino)) throw new Error("文件操作清单格式错误");
  new Date(entry.sourceIdentity.mtimeMs).toISOString();
}
class StorageEngine {
  constructor(store2) {
    this.store = store2;
  }
  assetFields = /* @__PURE__ */ new Map();
  fileFields = /* @__PURE__ */ new Map();
  filesByAsset = /* @__PURE__ */ new Map();
  entriesByTask = /* @__PURE__ */ new Map();
  assetPaths = /* @__PURE__ */ new Map();
  order = null;
  async load() {
    await this.store.load();
    try {
      this.validateState();
      this.rebuild();
    } catch (e) {
      await this.store.close(false);
      throw e;
    }
  }
  assetPath(libraryId, p) {
    return libraryId + ":" + normalized(p);
  }
  rows(type) {
    return this.store.values(type);
  }
  // 验证资料元信息及存储模式，原地索引必须指向绝对路径的文件夹。
  checkAsset(a) {
    validation.positiveId(a.id);
    validation.positiveId(a.libraryId);
    validation.positiveId(a.categoryId);
    validation.metadata(a);
    if (a.storageMode !== void 0 && !["managed", "reference"].includes(a.storageMode)) throw new Error("资料存储模式无效");
    if (a.storageMode === "reference" && (a.kind !== "directory" || typeof a.sourcePath !== "string" || !path.isAbsolute(a.sourcePath) || a.sourcePath.includes("\0"))) throw new Error("原地索引必须使用文件夹绝对路径");
    if (a.skipImageIndex !== void 0 && typeof a.skipImageIndex !== "boolean") throw new Error("图片索引选项无效");
    if (a.kind !== "directory" && a.skipImageIndex) throw new Error("图片索引选项仅适用于文件夹");
    if (!["file", "directory"].includes(a.kind) || !["active", "pending-cleanup", "missing", "deleted"].includes(a.state) || !Number.isSafeInteger(a.size) || a.size < 0) throw new Error("资产类型、状态或大小无效");
    const category = this.store.get("category", a.categoryId);
    if (!this.store.get("library", a.libraryId) || !category || category.libraryId !== a.libraryId) throw new Error("分类不属于所属资料库");
    if (a.relativePath !== category.name + "/" + validation.filename(a.fileName) || typeof a.originalName !== "string" || typeof a.sourcePath !== "string") throw new Error("资产路径格式错误");
    if (!Number.isFinite(Date.parse(a.importedAt)) || !Number.isFinite(Date.parse(a.modifiedAt))) throw new Error("资产时间无效");
  }
  checkTask(task) {
    if (typeof task.id !== "string" || !["import", "rename", "move", "delete"].includes(task.kind) || !stages.has(task.stage) || !validation.object(task.asset) || typeof task.source !== "string" || typeof task.target !== "string") throw new Error("文件任务格式错误");
    validation.positiveId(task.libraryId);
    if (!this.store.get("library", task.libraryId)) throw new Error("文件任务所属资料库不存在");
  }
  validateState() {
    for (const type of ["library", "category", "asset", "file", "legacy"]) for (const [id, value] of this.store.records.get(type)) {
      if (!validation.object(value) || value.id !== Number(id) || Number(id) > this.store.counters[type]) throw new Error(type + " 记录 ID 与计数器不一致");
    }
    const roots = /* @__PURE__ */ new Set();
    for (const l of this.rows("library")) {
      if (typeof l.root !== "string" || !path.isAbsolute(l.root) || typeof l.name !== "string" || roots.has(normalized(l.root))) throw new Error("资料库记录无效或重复");
      roots.add(normalized(l.root));
    }
    const categoryKeys = /* @__PURE__ */ new Set();
    for (const c of this.rows("category")) {
      validation.filename(c.name);
      const key = c.libraryId + ":" + c.name.toLowerCase();
      if (!this.store.get("library", c.libraryId) || categoryKeys.has(key)) throw new Error("分类记录无效或重复");
      categoryKeys.add(key);
    }
    const paths = /* @__PURE__ */ new Set();
    for (const a of this.rows("asset")) {
      this.checkAsset(a);
      const key = this.assetPath(a.libraryId, a.relativePath);
      if (a.state !== "deleted") {
        if (paths.has(key)) throw new Error("资产路径重复");
        paths.add(key);
      }
    }
    const children = /* @__PURE__ */ new Set();
    for (const f of this.rows("file")) {
      relativeFile(f.relativePath);
      const a = this.store.get("asset", f.assetId), key = f.assetId + ":" + f.relativePath;
      if (!a || a.kind !== "directory" || children.has(key) || f.fileName !== f.relativePath.split("/").at(-1) || !Number.isSafeInteger(f.size) || f.size < 0 || !Number.isFinite(Date.parse(f.modifiedAt))) throw new Error("内部文件索引无效");
      children.add(key);
    }
    for (const [id, value] of this.store.records.get("task")) {
      const task = value;
      if (task.id !== id) throw new Error("任务 ID 不一致");
      this.checkTask(task);
    }
    for (const [id, value] of this.store.records.get("task-entry")) {
      const item = value;
      if (!item.entry || !this.store.get("task", item.taskId) || entryId(item.taskId, item.entry.relativePath) !== id) throw new Error("操作清单所属任务无效");
      validEntry(item.entry);
    }
  }
  fields(values) {
    return {
      fields: values,
      text: values.join("\n").toLowerCase()
    };
  }
  // 为资料建立搜索字段，原地索引包含真实源目录而非虚构的归档位置。
  parentFields(a) {
    const l = this.store.get("library", a.libraryId);
    const actualPath = a.storageMode === "reference" ? a.sourcePath : path.join(l.root, ...a.relativePath.split("/"));
    return this.fields([a.fileName, a.relativePath, actualPath, a.title, a.company, ...a.tags, a.description, a.rawText, JSON.stringify(a.extra)]);
  }
  // 为内部文件建立名称、相对路径及真实绝对路径搜索字段。
  childFields(f) {
    const a = this.store.get("asset", f.assetId), l = this.store.get("library", a.libraryId);
    const root = a.storageMode === "reference" ? a.sourcePath : path.join(l.root, ...a.relativePath.split("/"));
    return this.fields([f.fileName, f.relativePath, path.join(root, ...f.relativePath.split("/"))]);
  }
  rebuild() {
    this.assetFields.clear();
    this.fileFields.clear();
    this.filesByAsset.clear();
    this.entriesByTask.clear();
    this.assetPaths.clear();
    this.order = null;
    for (const a of this.rows("asset")) {
      this.assetFields.set(a.id, this.parentFields(a));
      if (a.state !== "deleted") this.assetPaths.set(this.assetPath(a.libraryId, a.relativePath), a.id);
    }
    for (const f of this.rows("file")) {
      this.fileFields.set(f.id, this.childFields(f));
      const files = this.filesByAsset.get(f.assetId) || /* @__PURE__ */ new Map();
      files.set(f.relativePath, f);
      this.filesByAsset.set(f.assetId, files);
    }
    for (const item of this.rows("task-entry")) {
      const entries = this.entriesByTask.get(item.taskId) || /* @__PURE__ */ new Map();
      entries.set(item.entry.relativePath, item.entry);
      this.entriesByTask.set(item.taskId, entries);
    }
  }
  async persist(changes, counters = this.store.counters) {
    const oldAssets = /* @__PURE__ */ new Map(), oldFiles = /* @__PURE__ */ new Map();
    for (const c of changes) {
      if (c.type === "asset") {
        const a = this.store.get("asset", c.id);
        if (a) oldAssets.set(a.id, a);
      }
      if (c.type === "file") {
        const f = this.store.get("file", c.id);
        if (f) oldFiles.set(f.id, f);
      }
    }
    await this.store.commit(changes, counters);
    for (const a of oldAssets.values()) if (a.state !== "deleted") this.assetPaths.delete(this.assetPath(a.libraryId, a.relativePath));
    for (const f of oldFiles.values()) {
      this.fileFields.delete(f.id);
      this.filesByAsset.get(f.assetId)?.delete(f.relativePath);
    }
    for (const c of changes) {
      if (c.type === "asset") {
        this.order = null;
        const a = this.store.get("asset", c.id);
        if (a) {
          this.assetFields.set(a.id, this.parentFields(a));
          if (a.state !== "deleted") this.assetPaths.set(this.assetPath(a.libraryId, a.relativePath), a.id);
          for (const file of this.filesByAsset.get(a.id)?.values() || []) this.fileFields.set(file.id, this.childFields(file));
        } else this.assetFields.delete(Number(c.id));
      }
      if (c.type === "file" && !c.delete) {
        const f = c.data;
        this.fileFields.set(f.id, this.childFields(f));
        const files = this.filesByAsset.get(f.assetId) || /* @__PURE__ */ new Map();
        files.set(f.relativePath, f);
        this.filesByAsset.set(f.assetId, files);
      }
      if (c.type === "task-entry" && !c.delete) {
        const item = c.data, entries = this.entriesByTask.get(item.taskId) || /* @__PURE__ */ new Map();
        entries.set(item.entry.relativePath, item.entry);
        this.entriesByTask.set(item.taskId, entries);
      }
    }
  }
  asset(id) {
    const a = this.store.get("asset", id);
    if (!a) return void 0;
    const l = this.store.get("library", a.libraryId), c = this.store.get("category", a.categoryId);
    return {
      ...a,
      libraryName: l.name,
      root: l.root,
      categoryName: c.name
    };
  }
  taskChange(task) {
    this.checkTask(task);
    return {
      type: "task",
      id: task.id,
      data: {
        ...task,
        entries: void 0
      }
    };
  }
  fileChanges(a, entries, counters) {
    if (a.kind !== "directory") throw new Error("只能为文件夹建立内部文件索引");
    const files = entries.filter((e) => e.kind === "file" && (!a.skipImageIndex || !isImageFile(e.relativePath))), remaining = /* @__PURE__ */ new Set(), changes = [];
    const existing = this.filesByAsset.get(a.id) || /* @__PURE__ */ new Map();
    for (const e of files) {
      validEntry(e);
      if (remaining.has(e.relativePath)) throw new Error("内部文件路径重复");
      remaining.add(e.relativePath);
    }
    for (const f of existing.values()) if (!remaining.has(f.relativePath)) changes.push({
      type: "file",
      id: f.id,
      delete: true
    });
    for (const e of files) {
      const f = {
        id: existing.get(e.relativePath)?.id || ++counters.file,
        assetId: a.id,
        relativePath: e.relativePath,
        fileName: e.relativePath.split("/").at(-1),
        size: e.sourceIdentity.size,
        modifiedAt: new Date(e.sourceIdentity.mtimeMs).toISOString()
      };
      changes.push({
        type: "file",
        id: f.id,
        data: f
      });
    }
    return changes;
  }
  recent() {
    return this.order ||= this.rows("asset").sort((a, b) => compare(b.importedAt, a.importedAt) || b.id - a.id).map((a) => a.id);
  }
  async regexMatches(pattern, rows) {
    if (pattern.length > 1e3) throw new Error("正则表达式最多 1000 个字符");
    try {
      new RegExp(pattern, "iu");
    } catch (e) {
      throw new Error("正则表达式无效：" + e.message);
    }
    const worker = new node_worker_threads.Worker(validation.getWorkerPath(__dirname, "regex-worker.js"), {
      workerData: {
        pattern,
        rows
      }
    });
    return new Promise((resolve, reject) => {
      const timer2 = setTimeout(() => {
        void worker.terminate();
        reject(new Error("正则搜索超时，请简化表达式"));
      }, 5e3);
      worker.once("message", (message) => {
        clearTimeout(timer2);
        void worker.terminate();
        if (message.error) reject(new Error(message.error));
        else resolve(new Set(message.ids));
      });
      worker.once("error", (e) => {
        clearTimeout(timer2);
        reject(e);
      });
      worker.once("exit", (code) => {
        if (code !== 0) {
          clearTimeout(timer2);
          reject(new Error("正则搜索进程已退出"));
        }
      });
    });
  }
  async matching(term, regex, ids) {
    if (!term) return {
      parents: ids,
      files: /* @__PURE__ */ new Set()
    };
    if (regex) {
      const parentRows = Array.from(ids, (id) => ({
        id,
        fields: this.assetFields.get(id).fields
      }));
      const fileRows = this.rows("file").filter((f) => ids.has(f.assetId)).map((f) => ({
        id: f.id,
        fields: this.fileFields.get(f.id).fields
      }));
      const [parents2, files2] = await Promise.all([this.regexMatches(term, parentRows), this.regexMatches(term, fileRows)]);
      return {
        parents: parents2,
        files: files2
      };
    }
    const lower = term.toLowerCase(), parents = /* @__PURE__ */ new Set(), files = /* @__PURE__ */ new Set();
    for (const id of ids) if (this.assetFields.get(id).text.includes(lower)) parents.add(id);
    for (const f of this.rows("file")) if (ids.has(f.assetId) && this.fileFields.get(f.id).text.includes(lower)) files.add(f.id);
    return {
      parents,
      files
    };
  }
  async search(q) {
    const eligible = /* @__PURE__ */ new Set();
    for (const id of this.recent()) {
      const a = this.store.get("asset", id);
      if (!q.includeDeleted && a.state === "deleted" || q.libraryId && a.libraryId !== q.libraryId || q.company && a.company !== q.company || q.category && this.store.get("category", a.categoryId).name.toLowerCase() !== q.category.toLowerCase()) continue;
      eligible.add(id);
    }
    const {
      parents,
      files
    } = await this.matching((q.term || "").trim(), !!q.regex, eligible);
    const hits = new Set(parents);
    for (const id of files) hits.add(this.store.get("file", id).assetId);
    const ids = this.recent().filter((id) => hits.has(id)), offset = Math.max(0, q.offset || 0), limit = Math.max(1, Math.min(200, q.limit || 50));
    const rows = ids.slice(offset, offset + limit).map((id) => this.asset(id));
    if (q.term) {
      for (const a of rows) if (a.kind === "directory") {
        const matches = Array.from(this.filesByAsset.get(a.id)?.values() || []).filter((f) => files.has(f.id)).sort((a2, b) => compare(a2.fileName, b.fileName) || compare(a2.relativePath, b.relativePath) || a2.id - b.id);
        a.matchedFileCount = matches.length;
        a.matchedFiles = matches.slice(0, 5);
      }
    }
    return {
      rows,
      total: ids.length
    };
  }
  async indexedFiles(assetId, term, limit, offset, regex = false) {
    let files = Array.from(this.filesByAsset.get(assetId)?.values() || []);
    if (term) {
      if (regex) {
        const matched = await this.regexMatches(term, files.map((f) => ({
          id: f.id,
          fields: this.fileFields.get(f.id).fields
        })));
        files = files.filter((f) => matched.has(f.id));
      } else files = files.filter((f) => this.fileFields.get(f.id).text.includes(term.toLowerCase()));
    }
    files.sort((a, b) => compare(a.fileName, b.fileName) || compare(a.relativePath, b.relativePath) || a.id - b.id);
    return {
      rows: files.slice(Math.max(0, offset), Math.max(0, offset) + Math.min(200, Math.max(1, limit))),
      total: files.length
    };
  }
  // 分派存储请求，并以日志事务原子保存资料、索引和任务状态。
  async command(r) {
    if (r.operation === "close") {
      await this.store.close();
      return;
    }
    this.store.assertHealthy();
    const counters = {
      ...this.store.counters
    };
    switch (r.operation) {
      case "libraries":
        return this.rows("library").sort((a, b) => a.id - b.id);
      case "createLibrary": {
        if (this.rows("library").some((l2) => normalized(l2.root) === normalized(r.root))) throw new Error("资料库已存在");
        const l = {
          id: ++counters.library,
          name: r.name,
          root: r.root,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        };
        const changes = [{
          type: "library",
          id: l.id,
          data: l
        }];
        for (const name of ["视频", "漫画", "游戏", "文档", "其他"]) {
          const c = {
            id: ++counters.category,
            libraryId: l.id,
            name
          };
          changes.push({
            type: "category",
            id: c.id,
            data: c
          });
        }
        await this.persist(changes, counters);
        return l;
      }
      case "categories":
        return this.rows("category").filter((c) => !r.libraryId || c.libraryId === r.libraryId).sort((a, b) => a.id - b.id);
      case "addCategory": {
        const name = validation.filename(r.name);
        if (!this.store.get("library", r.libraryId)) throw new Error("资料库不存在");
        if (this.rows("category").some((c2) => c2.libraryId === r.libraryId && c2.name.toLowerCase() === name.toLowerCase())) throw new Error("分类已存在");
        const c = {
          id: ++counters.category,
          libraryId: r.libraryId,
          name
        };
        await this.persist([{
          type: "category",
          id: c.id,
          data: c
        }], counters);
        return c;
      }
      case "asset":
        return this.asset(r.id);
      case "assetByPath":
        return this.asset(this.assetPaths.get(this.assetPath(r.libraryId, r.relativePath)) || 0);
      case "assetAtSource":
        return this.asset(this.rows("asset").find(
          // 匹配源目录本身、它的内部路径或包含它的父目录。
          (a) => {
            if (a.storageMode !== "reference" || a.state === "deleted") return false;
            const source = normalized(a.sourcePath), target = normalized(r.source);
            return source === target || target.startsWith(source + path.sep) || source.startsWith(target + path.sep);
          }
        )?.id || 0);
      case "assetContainingPath": {
        const parts = r.relativePath.split("/");
        while (parts.length >= 2) {
          const id = this.assetPaths.get(this.assetPath(r.libraryId, parts.join("/"))), a = id ? this.asset(id) : void 0;
          if (a && a.storageMode !== "reference" && (parts.length === r.relativePath.split("/").length || a.kind === "directory")) return a;
          parts.pop();
        }
        return void 0;
      }
      case "assetsUnderPath":
        return this.rows("asset").filter((a) => a.libraryId === r.libraryId && a.state !== "deleted" && normalized(a.relativePath).startsWith(normalized(r.relativePath) + "/")).length;
      case "search":
        return this.search(r.query);
      case "companies":
        return [...new Set(this.rows("asset").filter((a) => a.state !== "deleted" && a.company).map((a) => a.company))].sort(compare);
      case "indexedFile":
        return this.store.get("file", r.id);
      case "indexedFiles":
        return this.indexedFiles(r.assetId, r.term, r.limit, r.offset, r.regex);
      case "indexDirectory": {
        const a = this.store.get("asset", r.assetId);
        if (!a) throw new Error("资产不存在");
        const changes = this.fileChanges(a, r.entries, counters), updated = {
          ...a,
          size: r.entries.filter((e) => e.kind === "file").reduce((n, e) => n + e.sourceIdentity.size, 0),
          modifiedAt: r.modifiedAt
        };
        this.checkAsset(updated);
        changes.push({
          type: "asset",
          id: a.id,
          data: updated
        });
        await this.persist(changes, counters);
        return this.asset(a.id);
      }
      case "edit": {
        const a = this.store.get("asset", r.id);
        if (!a) throw new Error("资产不存在");
        const updated = {
          ...a,
          ...validation.metadata(r.metadata)
        };
        await this.persist([{
          type: "asset",
          id: a.id,
          data: updated
        }]);
        return this.asset(a.id);
      }
      case "state": {
        const a = this.store.get("asset", r.id);
        if (!a) throw new Error("资产不存在");
        const updated = {
          ...a,
          state: r.state
        };
        this.checkAsset(updated);
        await this.persist([{
          type: "asset",
          id: a.id,
          data: updated
        }]);
        return;
      }
      case "taskSave":
        await this.persist([this.taskChange(r.task)]);
        return;
      case "taskBegin": {
        if (this.store.get("task", r.task.id)) throw new Error("任务 ID 已存在");
        const changes = [this.taskChange(r.task)], seen = /* @__PURE__ */ new Set();
        for (const entry of r.task.entries || []) {
          validEntry(entry);
          if (seen.has(entry.relativePath)) throw new Error("操作清单路径重复");
          seen.add(entry.relativePath);
          changes.push({
            type: "task-entry",
            id: entryId(r.task.id, entry.relativePath),
            data: {
              taskId: r.task.id,
              entry
            }
          });
        }
        await this.persist(changes);
        return;
      }
      case "taskEntrySave": {
        if (!this.store.get("task", r.taskId)) throw new Error("操作清单所属任务不存在");
        validEntry(r.entry);
        await this.persist([{
          type: "task-entry",
          id: entryId(r.taskId, r.entry.relativePath),
          data: {
            taskId: r.taskId,
            entry: r.entry
          }
        }]);
        return;
      }
      case "taskDetail": {
        const t = this.store.get("task", r.id);
        if (!t) return void 0;
        return {
          ...t,
          asset: {
            ...t.asset,
            kind: t.asset.kind || "file"
          },
          ...t.asset.kind === "directory" && t.kind !== "delete" ? {
            entries: Array.from(this.entriesByTask.get(t.id)?.values() || [])
          } : {}
        };
      }
      case "tasks":
        return this.rows("task").filter((t) => !terminal.has(t.stage));
      case "commit": {
        const persisted = this.store.get("task", r.task.id);
        if (r.task.asset.storageMode === "reference" && persisted?.stage === "done" && persisted.assetId) return this.asset(persisted.assetId);
        const task = r.task, id = task.assetId || ++counters.asset, a = {
          ...task.asset,
          ...validation.metadata(task.asset),
          id,
          kind: task.asset.kind || "file"
        };
        this.checkAsset(a);
        if (task.assetId && this.store.get("asset", id)?.libraryId !== task.libraryId) throw new Error("资产不存在");
        const collision = this.assetPaths.get(this.assetPath(a.libraryId, a.relativePath));
        if (a.state !== "deleted" && collision && collision !== id) throw new Error("目标路径已有资产，禁止覆盖");
        const changes = [{
          type: "asset",
          id,
          data: a
        }, this.taskChange({
          ...task,
          assetId: id,
          stage: a.storageMode === "reference" ? "done" : "committed"
        })];
        if (a.kind === "directory" && task.kind !== "delete" && (a.storageMode !== "reference" || task.kind === "import")) changes.push(...this.fileChanges(a, a.storageMode === "reference" ? task.entries || [] : Array.from(this.entriesByTask.get(task.id)?.values() || []), counters));
        await this.persist(changes, counters);
        return this.asset(id);
      }
      case "legacy": {
        const rows = this.rows("legacy").filter((a) => (a.fileName + "\n" + a.filePath).toLowerCase().includes(r.term.toLowerCase())).sort((a, b) => b.id - a.id);
        return {
          rows: rows.slice(r.offset, r.offset + Math.min(200, r.limit)),
          total: rows.length
        };
      }
      case "info":
        return {
          ready: true,
          dataPath: this.store.dataPath,
          totalRecords: this.rows("asset").filter((a) => a.state !== "deleted").length,
          legacyRecords: this.store.records.get("legacy").size
        };
    }
  }
}
const port = node_worker_threads.parentPort, store = new JsonlStore(node_worker_threads.workerData.dataPath), engine = new StorageEngine(store);
let queue = Promise.resolve(), timer;
function compactLater() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    queue = queue.then(() => store.compact()).catch((e) => console.error("JSONL 快照整理失败", e));
  }, 1500);
  timer.unref();
}
void engine.load().then(() => {
  port.on("message", (request) => {
    if (request.operation === "close") clearTimeout(timer);
    queue = queue.then(async () => {
      try {
        const sequence = store.sequence, result = await engine.command(request);
        port.postMessage({
          id: request.requestId,
          result
        });
        if (request.operation === "close") port.close();
        else if (store.sequence !== sequence) compactLater();
      } catch (e) {
        port.postMessage({
          id: request.requestId,
          error: e.message
        });
      }
    });
  });
  port.postMessage({
    id: 0,
    result: true
  });
}).catch((e) => {
  port.postMessage({
    id: 0,
    error: "无法打开本地 JSONL 存储 " + node_worker_threads.workerData.dataPath + "：" + e.message
  });
});
