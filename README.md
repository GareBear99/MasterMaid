# MasterMaid

**Auto-mastering by the Maid Audio suite.** MasterMaid measures your song
first — integrated loudness, true peak, and spectral band-energy shares —
then applies FreeEQ8, SpaceMaid, and GlueMaid only where the
measurements say they are needed. BassMaid integration is coming soon
and is not applied in this release. Nothing is forced and nothing is guessed:
every move is bounded, explained, and printed in the decision report.

Website: https://garebear99.github.io/MasterMaid/ — master a song in
your browser; your file never leaves your machine.

## The chain

1. **FreeEQ8** — spectral rebalance against reference band shares measured
   from released TizWildin masters. Adaptive Q exactly as the shipped
   processor (`Q_eff = Q × (1 + |gain| × 0.12)`), Auto Gain RMS
   compensation, 24 Hz high-pass.
2. **SpaceMaid** — wet-only parallel cohesion (Hall Long / Leylines,
   ducking, Auto Band), 24 dB below the dry signal, only when the mix
   measures dry. Never a wash over the vocal.
3. **GlueMaid** — parallel Smart Glue + CRUSH at 35% mix. Full-mix CRUSH
   measurably flattens vocals; parallel keeps the character without the
   squash.
4. **BassMaid — coming soon.** Not applied in this release. When it
   joins the chain it will run only when the low end measures genuinely
   weak; a song whose low end needs reduction never gets a bass enhancer.
5. **Finish** — linear gain to target loudness (−14 LUFS default),
   −1 dBTP true-peak ceiling enforced by re-measurement, metadata scrubbed
   to title and artist only. No oversampling, no lookahead limiter.

## CLI

```
python3 mastermaid.py song.wav -o master.wav --title "Song" --artist "You"
python3 mastermaid.py song.wav --analyse-only   # decision report only
```

Requires Python 3, NumPy, and FFmpeg (SciPy optional; its pocketfft
roughly halves analysis time when present).

## Transport: SPSC + triple buffer

Analysis never blocks the page. Three frame slots rotate between the
page and an analysis worker by zero-copy transfer (triple buffer), with
bounded single-producer/single-consumer descriptor rings controlling
slot flow on both sides; the analyser itself is preallocated and
allocation-free per frame, using a packed real-input FFT. The same
module ships SharedArrayBuffer atomic `SpscRing`/`TripleBuffer`
primitives for cross-origin-isolated and native stages. Measured on a
227 s song: original analysis 2.4–2.6 s frozen on the main thread, new
pipeline ~0.7 s in a worker. Design, measurements, and tests:
[docs/TRANSPORT.md](docs/TRANSPORT.md).

## Proof

On TizWildin's “Call It What You Want” (source −14.69 LUFS, 63.4% of
energy below 250 Hz, 6.8% above 2 kHz) the engine independently chose a
−1.29 dB low shelf at 65 Hz, +1.45 dB air at 10.5 kHz, SpaceMaid on,
BassMaid not applied — the same decisions as the manual Maid master — and
delivered **−14.24 LUFS at −1.05 dBTP**, metadata title/artist only,
verified on the delivered file.

## Roadmap

- BassMaid integration (coming soon), then native plugin rendering
  (FreeEQ8/SpaceMaid/GlueMaid/BassMaid binaries)
  replacing the FFmpeg approximation stage, decision engine unchanged.
- Reference-track matching: master toward a song you choose.
- ARC Audio Bench citizenship: every decision threshold benchmarked.
- Maid Suite integration: MasterMaid as the suite's mastering stage.

## More from TizWildin

[FreeEQ8](https://github.com/GareBear99/FreeEQ8) ·
[GlueMaid](https://garebear99.github.io/GlueMaid/) ·
[SpaceMaid](https://github.com/GareBear99/SpaceMaid) ·
[BassMaid](https://github.com/GareBear99/BassMaid) ·
[TizWildin Entertainment Hub](https://garebear99.github.io/TizWildinEntertainmentHUB/) ·
[Support development](https://buymeacoffee.com/garebear99)
