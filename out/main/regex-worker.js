"use strict";
const node_worker_threads = require("node:worker_threads");
const {
  pattern,
  rows
} = node_worker_threads.workerData;
try {
  const regex = new RegExp(pattern, "iu");
  const ids = rows.filter((row) => row.fields.some((value) => regex.test(value))).map((row) => row.id);
  node_worker_threads.parentPort.postMessage({
    ids
  });
} catch (e) {
  node_worker_threads.parentPort.postMessage({
    error: e.message
  });
}
