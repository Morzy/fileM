import { parentPort, workerData } from 'node:worker_threads';
import { JsonlStore } from './jsonl-store';
import { StorageEngine } from './storage-engine';
import type { StorageRequest, StorageResponse } from './storage-types';
const port = parentPort!,
  store = new JsonlStore(workerData.dataPath),
  engine = new StorageEngine(store);
let queue = Promise.resolve(),
  timer: ReturnType<typeof setTimeout> | undefined;

function compactLater(): void {
  clearTimeout(timer);
  timer = setTimeout(() => {
    queue = queue.then(() => store.compact()).catch(e => console.error('JSONL 快照整理失败', e));
  }, 1500);
  timer.unref();
}

void engine.load().then(() => {
  port.on('message', (request: StorageRequest) => {
    if (request.operation === 'close') {clearTimeout(timer);}
    queue = queue.then(async () => {
      try {
        const sequence = store.sequence,
          result = await engine.command(request);
        port.postMessage({
          id: request.requestId,
          result
        } satisfies StorageResponse);
        if (request.operation === 'close') {port.close();}else if (store.sequence !== sequence) {compactLater();}
      } catch (e) {
        port.postMessage({
          id: request.requestId,
          error: (e as Error).message
        });
      }
    });
  });
  port.postMessage({
    id: 0,
    result: true
  });
}).catch(e => {
  port.postMessage({
    id: 0,
    error: '无法打开本地 JSONL 存储 ' + workerData.dataPath + '：' + e.message
  });
});
