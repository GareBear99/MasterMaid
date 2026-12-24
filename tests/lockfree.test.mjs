// MasterMaid transport + analyser tests. Run: node --test 'tests/*.test.mjs'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { SpscRing, TripleBuffer, SpscQueue } from '../lockfree.js';
import { createAnalyser } from '../analyse-core.js';

test('SpscRing: order, wraparound, full refuses, empty undefined', () => {
  const ring = new SpscRing(8);
  assert.equal(ring.tryPop(), undefined);
  for (let round = 0; round < 1000; round++) {
    for (let i = 0; i < 8; i++) assert.equal(ring.tryPush(round * 8 + i), true);
    assert.equal(ring.tryPush(-1), false); // full: refuse, never block/grow
    assert.equal(ring.size, 8);
    for (let i = 0; i < 8; i++) assert.equal(ring.tryPop(), round * 8 + i);
  }
  assert.equal(ring.size, 0);
});

test('SpscQueue: same contract on one thread', () => {
  const q = new SpscQueue(4);
  assert.ok(q.empty);
  for (let i = 0; i < 4; i++) assert.equal(q.tryPush(i), true);
  assert.ok(q.full);
  assert.equal(q.tryPush(99), false);
  assert.deepEqual([q.tryPop(), q.tryPop(), q.tryPop(), q.tryPop()], [0, 1, 2, 3]);
  assert.equal(q.tryPop(), undefined);
});

test('TripleBuffer: newest complete frame, writer laps reader safely', () => {
  const tb = new TripleBuffer(64);
  assert.equal(tb.acquire(), false); // nothing published yet
  for (let seq = 1; seq <= 500; seq++) {
    tb.writeView().fill(seq);
    tb.publish();
    if (seq % 7 === 0) { // reader slower than writer: gets newest, untorn
      assert.equal(tb.acquire(), true);
      const view = tb.readView();
      for (const v of view) assert.equal(v, seq);
      assert.equal(tb.acquire(), false); // no newer frame since
    }
  }
});

test('SpscRing across threads: 1e6 items, strict order, no loss', async () => {
  const ring = new SpscRing(1024);
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    const head = new Int32Array(workerData.buffer, 0, 1);
    const tail = new Int32Array(workerData.buffer, 64, 1);
    const slots = new Int32Array(workerData.buffer, 128, 1024);
    let expected = 0;
    while (expected < workerData.count) {
      const t = Atomics.load(tail, 0), h = Atomics.load(head, 0);
      if (h === t) { Atomics.wait(head, 0, h, 1); continue; }
      const v = slots[t & 1023];
      if (v !== expected) { parentPort.postMessage({error: 'order', expected, v}); process.exit(1); }
      Atomics.store(tail, 0, t + 1);
      expected++;
    }
    parentPort.postMessage({done: expected});
  `, { eval: true, workerData: { buffer: ring.buffer, count: 1_000_000 } });
  const done = new Promise((res, rej) => {
    worker.on('message', (m) => (m.error ? rej(new Error(JSON.stringify(m))) : res(m.done)));
    worker.on('error', rej);
  });
  for (let i = 0; i < 1_000_000;) {
    if (ring.tryPush(i)) i++;
    else await new Promise((r) => setImmediate(r)); // full: yield, never lose
  }
  assert.equal(await done, 1_000_000);
  await worker.terminate();
});

test('TripleBuffer across threads: reader never sees a torn frame', async () => {
  const tb = new TripleBuffer(256);
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    const state = new Int32Array(workerData.buffer, 0, 1);
    const frames = [0,1,2].map(i => new Float32Array(workerData.buffer, 64 + i*1024, 256));
    const unpack = s => ({write:s&3, read:(s>>2)&3, latest:(s>>4)&3, dirty:(s>>6)&1});
    let reads = 0, last = 0;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const s = Atomics.load(state, 0);
      const {write, read, latest, dirty} = unpack(s);
      if (!dirty) continue;
      const next = write | (latest<<2) | (read<<4);
      if (Atomics.compareExchange(state, 0, s, next) !== s) continue;
      const view = frames[latest];
      const seq = view[0];
      for (const v of view) if (v !== seq) {
        parentPort.postMessage({error:'torn', seq, v}); process.exit(1);
      }
      if (seq < last) { parentPort.postMessage({error:'rewound', seq, last}); process.exit(1); }
      last = seq; reads++;
      if (seq >= workerData.count) break;
    }
    parentPort.postMessage({reads, last});
  `, { eval: true, workerData: { buffer: tb.buffer, count: 200_000 } });
  const done = new Promise((res, rej) => {
    worker.on('message', (m) => (m.error ? rej(new Error(JSON.stringify(m))) : res(m)));
    worker.on('error', rej);
  });
  for (let seq = 1; seq <= 200_000; seq++) {
    tb.writeView().fill(seq);
    tb.publish();
    if (seq % 4096 === 0) await new Promise((r) => setImmediate(r));
  }
  const { reads, last } = await done;
  assert.equal(last, 200_000);
  assert.ok(reads > 0);
  await worker.terminate();
});

test('analyser: shares sum to 100, tone lands in its band, exact RMS/peak', () => {
  const sr = 48000, n = 32768;
  const analyser = createAnalyser(n);
  const frame = new Float32Array(n);
  for (let f = 0; f < 4; f++) {
    for (let i = 0; i < n; i++)
      frame[i] = 0.5 * Math.sin((2 * Math.PI * 100 * (f * n + i)) / sr);
    analyser.pushFrame(frame, n);
  }
  const r = analyser.result(sr);
  assert.ok(Math.abs(r.shares.reduce((a, b) => a + b, 0) - 100) < 1e-9);
  assert.ok(r.shares[1] > 90, `100 Hz tone should dominate 60-250 Hz, got ${r.shares[1]}`);
  assert.ok(Math.abs(r.rmsDb - 20 * Math.log10(0.5 / Math.SQRT2)) < 0.01);
  assert.ok(Math.abs(r.peakDb - 20 * Math.log10(0.5)) < 0.01);
  assert.equal(r.frames, 4);
});
