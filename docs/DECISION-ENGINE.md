# MasterMaid decision engine

Reference band shares (%) measured from released TizWildin masters:
20–60 Hz 17.6, 60–250 35.0, 250–500 12.0, 500–1000 11.0, 1–2 kHz 8.0,
2–8 kHz 12.0, 8–20 kHz 4.4.

- Low shelf (65 Hz): `clamp((52.6 − low%) × 0.12, −3, +2)` dB.
- Air shelf (10.5 kHz): `clamp((16.4 − presence%) × 0.15, −1, +2)` dB.
- Adaptive Q: shipped FreeEQ8 formula; larger moves become narrower.
- Auto Gain: shipped FreeEQ8 RMS compensation (512-sample blocks,
  ±24 dB clamp, ~100 ms smoothing) in the native stage.
- SpaceMaid on iff presence < 75% of reference; wet −24 dB under dry.
- GlueMaid parallel 35% (20% when already loud); never full-mix.
- BassMaid: coming soon, not applied in this release. Planned rule:
  on iff low < 70% of reference.
- Final linear gain to target; re-measure; trim until true peak ≤ −1 dBTP.
