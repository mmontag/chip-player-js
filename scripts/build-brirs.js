#!/usr/bin/env node

/**
 * Downloads curated 2.0 stereo BRIR pairs (A-30 left speaker, A30 right speaker)
 * from ShanonPearce/ASH-Listening-Set (CC BY-NC-SA 4.0), normalizes broadband
 * loudness to a consistent target, trims trailing silence with a cosine fade,
 * and packs each model into a 4-channel 16-bit PCM WAV for Web Audio ConvolverNode:
 *
 *   ch0: L -> L (A-30 left ear)
 *   ch1: L -> R (A-30 right ear)
 *   ch2: R -> L (A30 left ear)
 *   ch3: R -> R (A30 right ear)
 */

const fs = require('fs');
const path = require('path');
const chalk = require('chalk');

const ASH_RAW_BASE = 'https://raw.githubusercontent.com/ShanonPearce/ASH-Listening-Set/master';
const OUT_DIR = path.resolve(__dirname, '../public/brir');

const TARGET_RMS_GAIN = 0.85; // ~-1.4 dB headroom relative to dry unity gain
const TRIM_THRESHOLD_DB = -75; // relative to impulse peak
const MIN_DURATION_SEC = 0.25;
const FADE_OUT_SEC = 0.02;

const MODELS = [
  {
    id: 'control-room',
    label: 'Control Room (WDR)',
    room: 'R02',
    config: 'C1',
    sourceName: 'Control Room 1, WDR Broadcast Studios',
    rt60: 0.235,
    listener: 'Neumann KU100',
  },
  {
    id: 'listening-room',
    label: 'Listening Room (Salford)',
    room: 'R04',
    config: 'C1',
    sourceName: 'Listening Room, University of Salford',
    rt60: 0.256,
    listener: 'B&K HATS Type 4100',
  },
  {
    id: 'living-room',
    label: 'Living Room (Calypso)',
    room: 'R01',
    config: 'C1',
    sourceName: 'Room Calypso, TU Berlin',
    rt60: 0.306,
    listener: 'KEMAR 45BA',
  },
  {
    id: 'ash-reference',
    label: 'ASH Reference Room',
    room: 'R32',
    config: 'C1',
    sourceName: 'ASH Listening Room (Virtual)',
    rt60: 0.350,
    listener: 'Neumann KU100',
  },
  {
    id: 'mixing-studio',
    label: 'Mixing Studio (Studio C)',
    room: 'R35',
    config: 'C1',
    sourceName: 'Studio C (Virtual)',
    rt60: 0.440,
    listener: 'Neumann KU100',
  },
  {
    id: 'broadcast-studio',
    label: 'Broadcast Studio (WDR)',
    room: 'R11',
    config: 'C2',
    sourceName: 'Small Broadcast Studio, WDR Broadcast Studios',
    rt60: 0.697,
    listener: 'Neumann KU100',
  },
  {
    id: 'auditorium',
    label: 'Auditorium (TU Berlin)',
    room: 'R10',
    config: 'C2',
    sourceName: 'Room Auditorium 3, TU Berlin',
    rt60: 0.738,
    listener: 'KEMAR 45BA',
  },
];

function parseWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid RIFF/WAVE header');
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (chunkId === 'fmt ') {
      audioFormat = buf.readUInt16LE(bodyStart);
      numChannels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataStart = bodyStart;
      dataSize = chunkSize;
    }

    offset = bodyStart + chunkSize + (chunkSize & 1);
  }

  if (dataStart < 0 || !numChannels || !sampleRate) {
    throw new Error('Missing fmt or data chunk in WAV');
  }
  if (audioFormat !== 1 || (bitsPerSample !== 16 && bitsPerSample !== 24)) {
    throw new Error(`Unsupported WAV format=${audioFormat} bits=${bitsPerSample}`);
  }

  const bytesPerSample = bitsPerSample / 8;
  const numFrames = Math.floor(dataSize / (numChannels * bytesPerSample));
  const channels = Array.from({ length: numChannels }, () => new Float64Array(numFrames));
  const scale = 1 << (bitsPerSample - 1);

  let pos = dataStart;
  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      let sample;
      if (bitsPerSample === 16) {
        sample = buf.readInt16LE(pos);
      } else {
        const b0 = buf[pos];
        const b1 = buf[pos + 1];
        const b2 = buf[pos + 2];
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val -= 0x1000000;
        sample = val;
      }
      channels[ch][i] = sample / scale;
      pos += bytesPerSample;
    }
  }

  return { sampleRate, numChannels, numFrames, channels };
}

// Deterministic Mulberry32 PRNG for reproducible TPDF dithering
function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function encodeWav16(channels, sampleRate, seed) {
  const numChannels = channels.length;
  const numFrames = channels[0].length;
  const bitsPerSample = 16;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const out = Buffer.alloc(44 + dataSize);

  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // WAVE_FORMAT_PCM
  out.writeUInt16LE(numChannels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * blockAlign, 28);
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(bitsPerSample, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataSize, 40);

  const rand = createRng(seed);
  let pos = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      // TPDF dither of +-1 LSB before 16-bit quantization
      const dither = (rand() - rand()) / 32768;
      const scaled = Math.round((channels[ch][i] + dither) * 32767);
      const clamped = Math.max(-32768, Math.min(32767, scaled));
      out.writeInt16LE(clamped, pos);
      pos += 2;
    }
  }
  return out;
}

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function buildModel(model, index) {
  const leftUrl = `${ASH_RAW_BASE}/BRIRs/${model.room}/BRIR_${model.room}_${model.config}_E0_A-30.wav`;
  const rightUrl = `${ASH_RAW_BASE}/BRIRs/${model.room}/BRIR_${model.room}_${model.config}_E0_A30.wav`;

  const [leftBuf, rightBuf] = await Promise.all([fetchBuffer(leftUrl), fetchBuffer(rightUrl)]);
  const left = parseWav(leftBuf);
  const right = parseWav(rightBuf);

  if (left.sampleRate !== right.sampleRate || left.numChannels !== 2 || right.numChannels !== 2) {
    throw new Error(`Mismatched L/R WAV specs for ${model.id}`);
  }

  const sr = left.sampleRate;
  const origFrames = Math.min(left.numFrames, right.numFrames);
  const chs = [
    left.channels[0].subarray(0, origFrames),  // L -> L
    left.channels[1].subarray(0, origFrames),  // L -> R
    right.channels[0].subarray(0, origFrames), // R -> L
    right.channels[1].subarray(0, origFrames), // R -> R
  ];

  // Uncorrelated stereo broadband RMS gain per ear
  let eLL = 0, eLR = 0, eRL = 0, eRR = 0;
  for (let i = 0; i < origFrames; i++) {
    eLL += chs[0][i] * chs[0][i];
    eLR += chs[1][i] * chs[1][i];
    eRL += chs[2][i] * chs[2][i];
    eRR += chs[3][i] * chs[3][i];
  }
  const rmsL = Math.sqrt(eLL + eRL);
  const rmsR = Math.sqrt(eLR + eRR);
  const avgRms = 0.5 * (rmsL + rmsR);

  // Compute uniform scale factor and ensure peak never exceeds 0.98
  let rawPeak = 0;
  for (const ch of chs) {
    for (let i = 0; i < origFrames; i++) {
      const a = Math.abs(ch[i]);
      if (a > rawPeak) rawPeak = a;
    }
  }
  let scale = TARGET_RMS_GAIN / avgRms;
  if (rawPeak * scale > 0.98) {
    scale = 0.98 / rawPeak;
  }

  // Find last significant frame above TRIM_THRESHOLD_DB relative to peak
  const threshold = rawPeak * Math.pow(10, TRIM_THRESHOLD_DB / 20);
  let lastSig = 0;
  for (let i = origFrames - 1; i >= 0; i--) {
    if (
      Math.abs(chs[0][i]) > threshold ||
      Math.abs(chs[1][i]) > threshold ||
      Math.abs(chs[2][i]) > threshold ||
      Math.abs(chs[3][i]) > threshold
    ) {
      lastSig = i;
      break;
    }
  }

  const fadeFrames = Math.round(FADE_OUT_SEC * sr);
  const minFrames = Math.round(MIN_DURATION_SEC * sr);
  const outFrames = Math.min(origFrames, Math.max(minFrames, lastSig + fadeFrames));

  const outChannels = chs.map(src => {
    const dst = new Float64Array(outFrames);
    for (let i = 0; i < outFrames; i++) {
      dst[i] = src[i] * scale;
    }
    const fadeStart = Math.max(0, outFrames - fadeFrames);
    for (let i = fadeStart; i < outFrames; i++) {
      const t = (i - fadeStart) / fadeFrames;
      dst[i] *= 0.5 * (1 + Math.cos(Math.PI * t));
    }
    return dst;
  });

  // Measure direct-sound arrival centroid in first 120 samples of ipsilateral ears (L->L, R->R)
  const directWindow = Math.min(120, outFrames);
  let directEnergy = 0;
  let weightedSum = 0;
  for (let i = 0; i < directWindow; i++) {
    const e = outChannels[0][i] * outChannels[0][i] + outChannels[3][i] * outChannels[3][i];
    directEnergy += e;
    weightedSum += i * e;
  }
  const directDelaySec = Number(((weightedSum / directEnergy) / sr).toFixed(5));

  const wavBytes = encodeWav16(outChannels, sr, 0xA5400001 + index);
  const outPath = path.join(OUT_DIR, `${model.id}.wav`);
  fs.writeFileSync(outPath, wavBytes);

  // Measure final RMS gain and peak for reporting
  let feLL = 0, feLR = 0, feRL = 0, feRR = 0, finalPeak = 0;
  for (let i = 0; i < outFrames; i++) {
    feLL += outChannels[0][i] ** 2;
    feLR += outChannels[1][i] ** 2;
    feRL += outChannels[2][i] ** 2;
    feRR += outChannels[3][i] ** 2;
    for (let c = 0; c < 4; c++) {
      const a = Math.abs(outChannels[c][i]);
      if (a > finalPeak) finalPeak = a;
    }
  }
  const finalRms = 0.5 * (Math.sqrt(feLL + feRL) + Math.sqrt(feLR + feRR));

  return {
    ...model,
    file: `${model.id}.wav`,
    sampleRate: sr,
    outFrames,
    durationSec: outFrames / sr,
    bytes: wavBytes.length,
    directDelaySec,
    finalRms,
    finalPeak,
  };
}

function buildReadme(results) {
  const rows = results.map(r =>
    `| \`${r.file}\` | ${r.label} | ${r.room} (${r.config}) – ${r.sourceName} | ${r.rt60.toFixed(2)}s | ${r.listener} | ${(r.bytes / 1024).toFixed(0)} KB |`
  ).join('\n');

  return `# Binaural Room Impulse Responses (BRIR)

These 4-channel true-stereo BRIR WAV files power Headphone Mode in Chip Player JS.

## Attribution & License

Derived from the **ASH Listening Set** (Audio Spatialisation for Headphones) by Shanon Pearce:
https://github.com/ShanonPearce/ASH-Listening-Set

Licensed under **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)**.
See [LICENSE.txt](./LICENSE.txt) for full license terms.

## Format & Processing

Each file is a 4-channel, 16-bit PCM WAV at 44,100 Hz packed for Web Audio \`ConvolverNode\` true-stereo (\`2 -> 4 -> 2\`) matrix convolution:

- Channel 0: Left speaker to Left ear (\`A-30\` ch0)
- Channel 1: Left speaker to Right ear (\`A-30\` ch1)
- Channel 2: Right speaker to Left ear (\`A30\` ch0)
- Channel 3: Right speaker to Right ear (\`A30\` ch1)

Prepared from the ASH Listening Set 24-bit stereo WAVs via \`scripts/build-brirs.js\`:
- Uniformly loudness-normalized to a broadband RMS target of \`${TARGET_RMS_GAIN}\` (\`convolver.normalize = false\`)
- Trimmed below \`${TRIM_THRESHOLD_DB} dB\` relative to peak with a \`${Math.round(FADE_OUT_SEC * 1000)} ms\` cosine fade-out
- TPDF-dithered to 16-bit PCM

## Included Models

| File | Label | ASH Source | RT60 | Dummy Head | Size |
|---|---|---|---|---|---|
${rows}
`;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log(chalk.cyan(`Building ${MODELS.length} true-stereo BRIR models into ${OUT_DIR}...`));

  const licenseBuf = await fetchBuffer(`${ASH_RAW_BASE}/LICENSE.txt`);
  fs.writeFileSync(path.join(OUT_DIR, 'LICENSE.txt'), licenseBuf);

  const results = [];
  for (let i = 0; i < MODELS.length; i++) {
    const model = MODELS[i];
    const res = await buildModel(model, i);
    results.push(res);
    console.log(
      chalk.green('  +'),
      chalk.bold(res.file.padEnd(22)),
      `${(res.bytes / 1024).toFixed(0).padStart(4)} KB`,
      `| ${res.durationSec.toFixed(3)}s`,
      `| rms=${res.finalRms.toFixed(3)}`,
      `| peak=${res.finalPeak.toFixed(3)}`,
      `| delay=${(res.directDelaySec * 1000).toFixed(2)}ms`
    );
  }

  fs.writeFileSync(path.join(OUT_DIR, 'README.md'), buildReadme(results));

  const totalKb = results.reduce((sum, r) => sum + r.bytes, 0) / 1024;
  console.log(chalk.cyan(`\nDone. Total size: ${totalKb.toFixed(0)} KB (${results.length} models).`));
  console.log(chalk.dim('\nBRIR_MODELS config snippet:'));
  for (const r of results) {
    console.log(`  { value: '${r.id}', label: '${r.label}', file: '${r.file}', directDelaySec: ${r.directDelaySec} },`);
  }
}

main();
