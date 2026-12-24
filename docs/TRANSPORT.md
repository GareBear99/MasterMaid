# MasterMaid transport: SPSC + triple buffer

MasterMaid's analysis pipeline is built on the same transport discipline
as the Maid plugins: single-producer/single-consumer rings, triple
buffering, bounded capacity, no locks, no allocation in the hot path,
and a producer that never blocks on the consumer while capacity exists.

## Browser pipeline (live site)

- Analysis runs in a Web Worker (`analyse-worker.js`); the page's main
  thread never runs an FFT, so the UI cannot freeze during measurement.
- Three 32768-sample frame slots rotate page → worker → page by
  zero-copy transferable `ArrayBuffer`s: one slot being filled with the
  mono mix, one being analysed, one returning. Producer and consumer
  never touch the same memory, because ownership moves with the slot.
- Free slots return through a bounded SPSC descriptor ring
  (`SpscQueue`, capacity 8) on the page; incoming descriptors enter the
  worker through its own SPSC ring and drain in strict FIFO order, with
  the finish descriptor ordered behind every frame. The producer waits
  only when all three slots are genuinely in flight (backpressure).
- The analyser core (`analyse-core.js`) preallocates its window,
  bit-reversal, and twiddle tables once and allocates nothing per
  frame. It uses a packed real-input FFT (one half-size complex
  transform plus even/odd reconstruction), measured identical band
  shares to the full complex FFT (max difference ~1e-14).
- RMS and peak are measured over every sample of the mono mix of all
  channels. (The first browser version analysed the left channel only
  and stride-sampled RMS; both are fixed.)

Why not `SharedArrayBuffer` on the public site: GitHub Pages cannot set
the COOP/COEP headers that cross-origin isolation requires, so shared
memory is unavailable to visitors. The transferable triple buffer gives
the same ownership guarantee without it.

## Shared-memory primitives (`lockfree.js`)

For contexts that can share memory — cross-origin-isolated pages,
AudioWorklet, and the native Maid stage — the same module ships:

- `SpscRing`: bounded lock-free SPSC ring over `SharedArrayBuffer`,
  cache-line-separated atomic head/tail, monotonic indices, power-of-two
  mask. `tryPush` refuses when full instead of blocking or growing.
- `TripleBuffer`: three Float32 frames with one atomic state word
  (write/read/latest indices + dirty bit). The indices are always a
  permutation of {0,1,2}, so writer and reader never share a slot;
  `publish()` swaps write↔latest, `acquire()` swaps read↔latest. The
  writer may lap the reader; the reader always gets the newest
  complete frame, never a torn one.
- `SpscQueue`: the same ring contract for one JS thread, used by the
  live browser pipeline above.

## Measured (227 s song, 48 kHz, this machine)

- Original browser analysis: 2.42–2.61 s on the main thread (frozen UI),
  two fresh 32768-element Float64Arrays and full Hann/twiddle
  recomputation per frame.
- New analyser core: 0.67–0.73 s including exact all-sample RMS/peak,
  in a worker; full triple-slot pipeline including transfers: ~0.72 s.
- CLI `band_shares`: SciPy pocketfft when available (optional),
  measured 0.21–0.24 s vs 0.49–0.54 s NumPy in the same session,
  identical accumulated sums; NumPy fallback remains exact.

## Tests

`node --test 'tests/*.test.mjs'` — ring order/wraparound/full-refusal,
triple-buffer newest-frame coherence, 1,000,000-item cross-thread SPSC
order with no loss, 200,000-frame cross-thread triple-buffer torn-frame
stress, analyser band/RMS/peak correctness, and the full triple-slot
pipeline matching direct analysis exactly.
