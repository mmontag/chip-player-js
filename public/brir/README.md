# Binaural Room Impulse Responses (BRIR)

These 4-channel true-stereo BRIR WAV files power Headphone Mode in Chip Player JS.

## Attribution & License

Derived from the **ASH Listening Set** (Audio Spatialisation for Headphones) by Shanon Pearce:
https://github.com/ShanonPearce/ASH-Listening-Set

Licensed under **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)**.
See [LICENSE.txt](./LICENSE.txt) for full license terms.

## Format & Processing

Each file is a 4-channel, 16-bit PCM WAV at 44,100 Hz packed for Web Audio `ConvolverNode` true-stereo (`2 -> 4 -> 2`) matrix convolution:

- Channel 0: Left speaker to Left ear (`A-30` ch0)
- Channel 1: Left speaker to Right ear (`A-30` ch1)
- Channel 2: Right speaker to Left ear (`A30` ch0)
- Channel 3: Right speaker to Right ear (`A30` ch1)

Prepared from the ASH Listening Set 24-bit stereo WAVs via `scripts/build-brirs.js`:
- Uniformly loudness-normalized to a broadband RMS target of `0.85` (`convolver.normalize = false`)
- Trimmed below `-75 dB` relative to peak with a `20 ms` cosine fade-out
- TPDF-dithered to 16-bit PCM

## Included Models

| File | Label | ASH Source | RT60 | Dummy Head | Size |
|---|---|---|---|---|---|
| `control-room.wav` | Control Room (WDR) | R02 (C1) – Control Room 1, WDR Broadcast Studios | 0.23s | Neumann KU100 | 86 KB |
| `listening-room.wav` | Listening Room (Salford) | R04 (C1) – Listening Room, University of Salford | 0.26s | B&K HATS Type 4100 | 96 KB |
| `living-room.wav` | Living Room (Calypso) | R01 (C1) – Room Calypso, TU Berlin | 0.31s | KEMAR 45BA | 162 KB |
| `ash-reference.wav` | ASH Reference Room | R32 (C1) – ASH Listening Room (Virtual) | 0.35s | Neumann KU100 | 143 KB |
| `mixing-studio.wav` | Mixing Studio (Studio C) | R35 (C1) – Studio C (Virtual) | 0.44s | Neumann KU100 | 138 KB |
| `broadcast-studio.wav` | Broadcast Studio (WDR) | R11 (C2) – Small Broadcast Studio, WDR Broadcast Studios | 0.70s | Neumann KU100 | 241 KB |
| `auditorium.wav` | Auditorium (TU Berlin) | R10 (C2) – Room Auditorium 3, TU Berlin | 0.74s | KEMAR 45BA | 292 KB |
