// MasterMaid lock-free transport primitives.
//
// Two families, one contract each:
//
// 1. SharedArrayBuffer + Atomics (SpscRing, TripleBuffer) for contexts
//    that can share memory: cross-origin-isolated pages, AudioWorklet,
//    and the native Maid stage. Single producer, single consumer, no
//    locks, no allocation after construction, bounded capacity, and a
//    full ring drops/refuses rather than ever blocking the producer.
//
// 2. SpscQueue, the same single-producer/single-consumer ring contract
//    for a single JS thread. The public GitHub Pages site cannot set
//    COOP/COEP headers, so SharedArrayBuffer is unavailable there; the
//    browser analysis pipeline therefore moves three frame slots between
//    the page and the analysis worker by zero-copy transferable
//    ArrayBuffers, with SpscQueue descriptor rings controlling slot flow
//    on both sides. That is a triple buffer in the strict sense: one
//    slot being filled, one in flight/being analysed, one returning, so
//    producer and consumer never touch the same memory and neither
//    waits on the other while a slot is available.

const CACHE_LINE_INTS = 16; // 64 bytes of Int32

function requirePowerOfTwo(n, name) {
  if (!Number.isInteger(n) || n < 2 || (n & (n - 1)) !== 0)
    throw new RangeError(`${name} capacity must be a power of two >= 2`);
}

/** Bounded lock-free SPSC ring of Int32 values over SharedArrayBuffer. */
export class SpscRing {
  constructor(capacity, shared = null) {
    requirePowerOfTwo(capacity, 'SpscRing');
    this.capacity = capacity;
    this.mask = capacity - 1;
    // Layout: head index | pad to cache line | tail index | pad | slots.
    const ints = CACHE_LINE_INTS * 2 + capacity;
    this.buffer = shared ?? new SharedArrayBuffer(ints * 4);
    if (this.buffer.byteLength < ints * 4)
      throw new RangeError('SpscRing shared buffer too small');
    this.head = new Int32Array(this.buffer, 0, 1); // producer-owned
    this.tail = new Int32Array(this.buffer, CACHE_LINE_INTS * 4, 1); // consumer-owned
    this.slots = new Int32Array(this.buffer, CACHE_LINE_INTS * 8, capacity);
  }
  /** Producer side only. Returns false when full; never blocks. */
  tryPush(value) {
    const head = Atomics.load(this.head, 0);
    const tail = Atomics.load(this.tail, 0);
    if (head - tail >= this.capacity) return false;
    this.slots[head & this.mask] = value | 0;
    // Seq-cst store publishes the slot write before the new head.
    Atomics.store(this.head, 0, head + 1);
    return true;
  }
  /** Consumer side only. Returns undefined when empty; never blocks. */
  tryPop() {
    const tail = Atomics.load(this.tail, 0);
    const head = Atomics.load(this.head, 0);
    if (head === tail) return undefined;
    const value = this.slots[tail & this.mask];
    Atomics.store(this.tail, 0, tail + 1);
    return value;
  }
  get size() {
    return Atomics.load(this.head, 0) - Atomics.load(this.tail, 0);
  }
}

/**
 * Lock-free triple buffer of Float32 frames over SharedArrayBuffer.
 *
 * One atomic state word holds three slot indices (write / read / latest)
 * plus a dirty bit. The three indices are always a permutation of
 * {0,1,2}, so writer and reader can never touch the same slot:
 * publish() swaps write<->latest and sets dirty; acquire() swaps
 * read<->latest and clears dirty. The writer may publish at any rate
 * (older unpublished frames are overwritten in place, never queued);
 * the reader always acquires the newest complete frame or keeps its
 * current one. Neither side ever blocks or allocates.
 */
export class TripleBuffer {
  constructor(frameLength, shared = null) {
    if (!Number.isInteger(frameLength) || frameLength < 1)
      throw new RangeError('TripleBuffer frameLength must be a positive integer');
    this.frameLength = frameLength;
    const stateBytes = CACHE_LINE_INTS * 4;
    const bytes = stateBytes + 3 * frameLength * 4;
    this.buffer = shared ?? new SharedArrayBuffer(bytes);
    if (this.buffer.byteLength < bytes)
      throw new RangeError('TripleBuffer shared buffer too small');
    this.state = new Int32Array(this.buffer, 0, 1);
    this.frames = [0, 1, 2].map(
      (i) => new Float32Array(this.buffer, stateBytes + i * frameLength * 4, frameLength),
    );
    // write=0, read=1, latest=2, dirty=0. Only the constructing side
    // initialises; a second side constructed over the same buffer must
    // pass {shared} after construction and must not re-initialise.
    if (!shared) Atomics.store(this.state, 0, TripleBuffer.pack(0, 1, 2, 0));
  }
  static pack(write, read, latest, dirty) {
    return write | (read << 2) | (latest << 4) | (dirty << 6);
  }
  static unpack(s) {
    return { write: s & 3, read: (s >> 2) & 3, latest: (s >> 4) & 3, dirty: (s >> 6) & 1 };
  }
  /** Writer side: frame to fill next. Stable until publish(). */
  writeView() {
    return this.frames[TripleBuffer.unpack(Atomics.load(this.state, 0)).write];
  }
  /** Writer side: make the filled frame the latest complete frame. */
  publish() {
    for (;;) {
      const s = Atomics.load(this.state, 0);
      const { write, read, latest } = TripleBuffer.unpack(s);
      const next = TripleBuffer.pack(latest, read, write, 1);
      if (Atomics.compareExchange(this.state, 0, s, next) === s) return;
    }
  }
  /**
   * Reader side: if a newer frame was published since the last acquire,
   * swap to it and return true; otherwise keep the current frame.
   */
  acquire() {
    for (;;) {
      const s = Atomics.load(this.state, 0);
      const { write, read, latest, dirty } = TripleBuffer.unpack(s);
      if (!dirty) return false;
      const next = TripleBuffer.pack(write, latest, read, 0);
      if (Atomics.compareExchange(this.state, 0, s, next) === s) return true;
    }
  }
  /** Reader side: current acquired frame. Stable until acquire(). */
  readView() {
    return this.frames[TripleBuffer.unpack(Atomics.load(this.state, 0)).read];
  }
}

/**
 * Bounded SPSC ring for one JS thread (descriptor/slot flow control).
 * Same contract as SpscRing: power-of-two capacity, monotonic head/tail,
 * tryPush refuses when full instead of blocking or growing, no
 * allocation after construction.
 */
export class SpscQueue {
  constructor(capacity) {
    requirePowerOfTwo(capacity, 'SpscQueue');
    this.capacity = capacity;
    this.mask = capacity - 1;
    this.slots = new Array(capacity);
    this.head = 0; // producer-owned
    this.tail = 0; // consumer-owned
  }
  tryPush(value) {
    if (this.head - this.tail >= this.capacity) return false;
    this.slots[this.head & this.mask] = value;
    this.head++;
    return true;
  }
  tryPop() {
    if (this.head === this.tail) return undefined;
    const value = this.slots[this.tail & this.mask];
    this.slots[this.tail & this.mask] = undefined;
    this.tail++;
    return value;
  }
  get size() {
    return this.head - this.tail;
  }
  get full() {
    return this.size >= this.capacity;
  }
  get empty() {
    return this.size === 0;
  }
}
