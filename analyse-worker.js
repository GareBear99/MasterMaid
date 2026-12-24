// MasterMaid analysis worker.
//
// The page owns three frame slots (the triple buffer) and transfers them
// here one at a time; this worker is the single consumer. Incoming slot
// descriptors enter a bounded SPSC ring and are drained in order; each
// analysed slot is transferred straight back so the page can refill it
// while the next slot is being analysed. Slot memory is never copied
// (transferable ArrayBuffers) and never shared, so producer and consumer
// cannot touch the same frame at the same time, and the page's main
// thread never runs an FFT.
import { createAnalyser } from './analyse-core.js';
import { SpscQueue } from './lockfree.js';

const FRAME = 32768;
const incoming = new SpscQueue(8); // descriptor ring: {slot, valid}
let analyser = null;
let sampleRate = 48000;
let draining = false;

function drain() {
  if (draining) return;
  draining = true;
  let item;
  while ((item = incoming.tryPop()) !== undefined) {
    if (item.type === 'finish') {
      self.postMessage({ type: 'result', result: analyser.result(sampleRate) });
      analyser = null;
    } else {
      analyser.pushFrame(new Float32Array(item.slot), item.valid);
      // Return the slot zero-copy; ownership passes back to the page.
      self.postMessage({ type: 'slot', slot: item.slot }, [item.slot]);
    }
  }
  draining = false;
}

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'init') {
    sampleRate = msg.sampleRate;
    analyser = createAnalyser(FRAME);
    return;
  }
  // Frame and finish descriptors keep strict FIFO order through the ring.
  if (!incoming.tryPush(msg)) {
    // Ring full means the page sent more slots than exist; that is a
    // protocol error, surfaced rather than silently dropped audio.
    self.postMessage({ type: 'error', message: 'analysis descriptor ring overflow' });
    return;
  }
  drain();
};
