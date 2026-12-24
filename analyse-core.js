// MasterMaid spectral analyser core: preallocated, allocation-free per
// frame, shared by the browser analysis worker and the Node tests.
//
// The previous browser analysis allocated two 32768-element Float64Arrays
// and recomputed every Hann coefficient and twiddle factor for every
// frame, on the page's main thread: measured 2.6 s of frozen UI for a
// 227 s song. Here the window, bit-reversal permutation, and twiddle
// tables are built once; pushFrame() reuses the same re/im/magnitude
// buffers forever and allocates nothing.

export const BANDS = [
  [20, 60], [60, 250], [250, 500], [500, 1000],
  [1000, 2000], [2000, 8000], [8000, 20000],
];

export function createAnalyser(frameSize = 32768) {
  if (!Number.isInteger(frameSize) || frameSize < 16 || (frameSize & (frameSize - 1)) !== 0)
    throw new RangeError('frameSize must be a power of two >= 16');
  const n = frameSize;
  const m = n / 2; // packed real FFT: one half-size complex transform
  const re = new Float64Array(m);
  const im = new Float64Array(m);
  const mag = new Float64Array(m);
  const win = new Float64Array(n);
  for (let i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);

  // Bit-reversal permutation, built once.
  const rev = new Uint32Array(m);
  const bits = Math.log2(m);
  for (let i = 0; i < m; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    rev[i] = r;
  }
  // Twiddle tables per stage, built once: stage len uses len/2 roots.
  const stages = [];
  for (let len = 2; len <= m; len <<= 1) {
    const half = len >> 1;
    const wr = new Float64Array(half);
    const wi = new Float64Array(half);
    for (let j = 0; j < half; j++) {
      const a = (-2 * Math.PI * j) / len;
      wr[j] = Math.cos(a);
      wi[j] = Math.sin(a);
    }
    stages.push({ len, half, wr, wi });
  }
  // Reconstruction roots W_n^k for unpacking the real-input spectrum.
  const cwr = new Float64Array(m);
  const cwi = new Float64Array(m);
  for (let k = 0; k < m; k++) {
    const a = (-2 * Math.PI * k) / n;
    cwr[k] = Math.cos(a);
    cwi[k] = Math.sin(a);
  }

  let frames = 0;
  let sumSquares = 0;
  let sampleCount = 0;
  let peak = 0;

  return {
    frameSize: n,
    get frames() { return frames; },
    /**
     * Consume one mono frame. `valid` is the number of real samples in
     * the frame (the tail frame of a song is zero-padded by the caller);
     * RMS/peak are measured over real samples only, every sample, not a
     * stride sample. Spectral accumulation uses full frames only, which
     * matches the previous analyser's frame selection.
     */
    pushFrame(frame, valid = frame.length) {
      const count = Math.min(valid, n);
      for (let i = 0; i < count; i++) {
        const v = frame[i];
        sumSquares += v * v;
        const a = v < 0 ? -v : v;
        if (a > peak) peak = a;
      }
      sampleCount += count;
      if (valid < n) return; // partial tail: level stats only, no spectrum
      // Pack even samples into re, odd samples into im (windowed), then
      // one half-size complex FFT yields the full real spectrum after
      // the standard even/odd reconstruction below. Measured identical
      // band shares to the full complex FFT (max diff ~1e-14) at
      // roughly one fifth of the original analyser's runtime.
      for (let i = 0; i < m; i++) {
        re[rev[i]] = frame[2 * i] * win[2 * i];
        im[rev[i]] = frame[2 * i + 1] * win[2 * i + 1];
      }
      for (const { len, half, wr, wi } of stages) {
        for (let i = 0; i < m; i += len) {
          for (let j = 0; j < half; j++) {
            const u = i + j;
            const v = u + half;
            const tr = re[v] * wr[j] - im[v] * wi[j];
            const ti = re[v] * wi[j] + im[v] * wr[j];
            re[v] = re[u] - tr;
            im[v] = im[u] - ti;
            re[u] += tr;
            im[u] += ti;
          }
        }
      }
      for (let k = 0; k < m; k++) {
        const mk = k === 0 ? 0 : m - k;
        const zkr = re[k], zki = im[k];
        const zmr = re[mk], zmi = -im[mk]; // conj(Z[m-k])
        const er = (zkr + zmr) / 2, ei = (zki + zmi) / 2; // even part E
        const orr = (zki - zmi) / 2, oi = -(zkr - zmr) / 2; // odd part O
        const xr = er + cwr[k] * orr - cwi[k] * oi;
        const xi = ei + cwr[k] * oi + cwi[k] * orr;
        mag[k] += xr * xr + xi * xi;
      }
      frames++;
    },
    result(sampleRate) {
      let total = 0;
      const raw = BANDS.map(([lo, hi]) => {
        let s = 0;
        const from = Math.floor((lo * n) / sampleRate);
        const to = Math.min(n / 2, Math.ceil((hi * n) / sampleRate));
        for (let i = from; i < to; i++) s += mag[i];
        total += s;
        return s;
      });
      const rms = sampleCount ? Math.sqrt(sumSquares / sampleCount) : 0;
      return {
        shares: raw.map((s) => (total > 0 ? (100 * s) / total : 0)),
        rmsDb: rms > 0 ? 20 * Math.log10(rms) : -Infinity,
        peakDb: peak > 0 ? 20 * Math.log10(peak) : -Infinity,
        frames,
        samples: sampleCount,
      };
    },
  };
}
