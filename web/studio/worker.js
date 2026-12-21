import { run } from './formats.js';
self.onmessage = async ({ data: { task, payload } }) => {
  try {
    self.postMessage({ result: await run(task, payload) });
  } catch (e) {
    self.postMessage({ error: e.message });
  }
};
