// End-to-end triple-slot pipeline protocol test.
//
// Mirrors index.html -> analyse-worker.js exactly: three transferable
// frame slots rotate producer -> consumer -> producer, free slots return
// through a bounded SpscQueue, descriptors enter the consumer through
// its own SpscQueue, and the finish descriptor is FIFO-ordered behind
// every frame. Node worker_threads stands in for the browser Worker;
// ArrayBuffer transfer (zero-copy ownership move) is real in both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { SpscQueue } from '../lockfree.js';
import { createAnalyser } from '../analyse-core.js';

const FRAME = 32768;
const SLOTS = 3;

function makeWorker() {
  return new Worker(`
    const { parentPort } = require('node:worker_threads');
    (async () => {
      const { createAnalyser } = await import(${JSON.stringify(new URL('../analyse-core.js', import.meta.url).href)});
      const { SpscQueue } = await import(${JSON.stringify(new URL('../lockfree.js', import.meta.url).href)});
      const incoming = new SpscQueue(8);
      let analyser = null, sampleRate = 48000;
      parentPort.on('message', (msg) => {
        if (msg.type === 'init') { sampleRate = msg.sampleRate; analyser = createAnalyser(32768); return; }
        if (!incoming.tryPush(msg)) { parentPort.postMessage({type:'error',message:'ring overflow'}); return; }
        let item;
        while ((item = incoming.tryPop()) !== undefined) {
          if (item.type === 'finish') {
            parentPort.postMessage({type:'result', result: analyser.result(sampleRate)});
            analyser = null;
          } else {
            analyser.pushFrame(new Float32Array(item.slot), item.valid);
            parentPort.postMessage({type:'slot', slot:item.slot}, [item.slot]);
          }
        }
      });
    })();
  `, { eval: true });
}

test('triple-slot SPSC pipeline matches direct analysis exactly', async () => {
  const sr = 48000, len = 227 * sr, ch = new Float32Array(len);
  let s = 12345;
  for (let i = 0; i < len; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    ch[i] = (s / 0x40000000 - 1) * 0.5 * Math.sin((2 * Math.PI * 220 * i) / sr);
  }
  const direct = createAnalyser(FRAME);
  for (let o = 0; o < len; o += FRAME) {
    const v = Math.min(FRAME, len - o);
    direct.pushFrame(ch.subarray(o, o + v), v);
  }
  const expected = direct.result(sr);

  const worker = makeWorker();
  try {
    let maxInFlight = 0;
    const result = await new Promise((resolve, reject) => {
      const free = new SpscQueue(8);
      for (let i = 0; i < SLOTS; i++) free.tryPush(new ArrayBuffer(FRAME * 4));
      let offset = 0, inFlight = 0, waiter = null;
      const wake = () => { if (waiter) { const w = waiter; waiter = null; w(); } };
      worker.on('message', (m) => {
        if (m.type === 'slot') { inFlight--; free.tryPush(m.slot); wake(); }
        else if (m.type === 'result') resolve(m.result);
        else if (m.type === 'error') reject(new Error(m.message));
      });
      worker.on('error', reject);
      worker.postMessage({ type: 'init', sampleRate: sr });
      (async () => {
        while (offset < len) {
          let slot = free.tryPop();
          while (slot === undefined) { await new Promise((r) => waiter = r); slot = free.tryPop(); }
          const frame = new Float32Array(slot);
          const valid = Math.min(FRAME, len - offset);
          frame.set(ch.subarray(offset, offset + valid));
          if (valid < FRAME) frame.fill(0, valid);
          offset += valid; inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          worker.postMessage({ type: 'frame', slot, valid }, [slot]);
        }
        while (inFlight > 0) await new Promise((r) => waiter = r);
        worker.postMessage({ type: 'finish' });
      })().catch(reject);
    });
    assert.equal(maxInFlight, SLOTS); // all three slots genuinely rotate
    assert.deepEqual(result.shares, expected.shares);
    assert.equal(result.rmsDb, expected.rmsDb);
    assert.equal(result.peakDb, expected.peakDb);
    assert.equal(result.frames, expected.frames);
    assert.equal(result.samples, len);
  } finally {
    await worker.terminate();
  }
});
