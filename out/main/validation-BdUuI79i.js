"use strict";
const path = require("node:path");
function getWorkerPath(directory, name = "storage-worker.js") {
  return path.join(directory, name).replace(path.sep + "app.asar" + path.sep, path.sep + "app.asar.unpacked" + path.sep);
}
function getDataPath(options) {
  const directory = options.packaged ? options.portableDirectory || path.dirname(options.executablePath) : options.appPath;
  return path.join(directory, "data", "records.jsonl");
}
const emptyMetadata = () => ({
  title: "",
  company: "",
  password: "",
  tags: [],
  description: "",
  rawText: "",
  extra: {}
});
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function filename(value) {
  if (typeof value !== "string" || !value.trim() || value !== value.trim() || value === "." || value === ".." || /[<>:"/\\|?*\x00-\x1f]/.test(value) || /[. ]$/.test(value) || /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(value) || Buffer.byteLength(value) > 240) {
    throw new Error("名称不符合 Windows 文件名规则，不能包含路径、保留名称、尾随空格或句点");
  }
  return value;
}
function positiveId(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("无效的记录 ID");
  return value;
}
function metadata(value) {
  if (!object(value)) throw new Error("信息必须是对象");
  const result = emptyMetadata();
  for (const key of ["title", "company", "password", "description", "rawText"]) {
    if (typeof value[key] !== "string") throw new Error(key + " 必须是文本");
    result[key] = value[key];
  }
  if (!Array.isArray(value.tags) || !value.tags.every((t) => typeof t === "string")) throw new Error("标签必须是文本数组");
  if (!object(value.extra)) throw new Error("扩展信息必须是 JSON 对象");
  result.tags = value.tags;
  result.extra = JSON.parse(JSON.stringify(value.extra));
  if (JSON.stringify(result).length > 2e6) throw new Error("信息超过 2 MB，请缩短后重试");
  return result;
}
exports.filename = filename;
exports.getDataPath = getDataPath;
exports.getWorkerPath = getWorkerPath;
exports.metadata = metadata;
exports.object = object;
exports.positiveId = positiveId;
