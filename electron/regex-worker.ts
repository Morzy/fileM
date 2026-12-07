import { parentPort, workerData } from 'node:worker_threads';
const {
  pattern,
  rows
} = workerData as {
  pattern: string;
  rows: {
    id: number;
    fields: string[];
  }[];
};
try {
  const regex = new RegExp(pattern, 'iu');
  const ids = rows.filter(row => row.fields.some(value => regex.test(value))).map(row => row.id);
  parentPort!.postMessage({
    ids
  });
} catch (e) {
  parentPort!.postMessage({
    error: (e as Error).message
  });
}
