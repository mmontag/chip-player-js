import autoBind from 'auto-bind';

/**
 * Compact Catmull-Rom Spline RGB Interpolator
 * Provides C1 continuity (smooth transitions at anchors).
 */
const createSplineScale = (hexColors, domain = [0, 255]) => {
  // Parse hex to [r, g, b]
  const points = hexColors.map(hex => [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16)
  ]);

  // Catmull-Rom basis function
  const interpolate = (t, p0, p1, p2, p3) => {
    const v0 = (p2 - p0) * 0.5;
    const v1 = (p3 - p1) * 0.5;
    const t2 = t * t, t3 = t2 * t;
    return (2 * p1 - 2 * p2 + v0 + v1) * t3 + (-3 * p1 + 3 * p2 - 2 * v0 - v1) * t2 + v0 * t + p1;
  };

  return (val) => {
    // Normalize input to [0, 1] then scale to array range
    let t = Math.max(0, Math.min(1, (val - domain[0]) / (domain[1] - domain[0])));
    t *= (points.length - 1);

    const i = Math.floor(t);
    const localT = t - i;

    // Boundary clamping for tangents
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[Math.min(points.length - 1, i + 1)];
    const p3 = points[Math.min(points.length - 1, i + 2)];

    return [0, 1, 2].map(channel => {
      const v = interpolate(localT, p0[channel], p1[channel], p2[channel], p3[channel]);
      return Math.round(Math.max(0, Math.min(255, v)));
    });
  };
};

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;
const packRGBA = (r, g, b, a = 255) => (
  IS_LITTLE_ENDIAN
    ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0
    : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0
);

const MODE_LINEAR = 0;
const MODE_LOG = 1;
const MODE_CONSTANT_Q = 2;

const WEIGHTING_NONE = 0;
const WEIGHTING_A = 1;
const REF_FRAME_MS = 1000 / 60;
const MAX_FRAME_DT_MS = 100;
const colorMap = createSplineScale([
  '#000000',
  '#0000a0',
  '#6000a0',
  '#962761',
  '#dd1440',
  '#f0b000',
  '#ffffa0',
  '#ffffff',
], [0, 255]);
const COLOR_LUT_U32 = Uint32Array.from({ length: 256 }, (_, i) => {
  const [r, g, b] = colorMap(i);
  return packRGBA(r, g, b, 255);
});
const BLACK_U32 = packRGBA(0, 0, 0, 255);
const SPEC_BG_U32 = packRGBA(0, 0, 0x33, 255);
const _debug = window.location.search.indexOf('debug=true') !== -1;
let _aWeightingLUT;
let _calcTime = 0;
let _totalTime = 0;
let _timeCount = 0;
let _lastTime = 0;

function _getAWeighting(f) {
  var f2 = f*f;
  return 1.5 * 1.2588966 * 148840000 * f2*f2 /
    ((f2 + 424.36) * Math.sqrt((f2 + 11599.29) * (f2 + 544496.41)) * (f2 + 148840000));
}

function _hasSignal(arr) {
  for (let i = 0, len = arr.length; i < len; i++) {
    if (arr[i] !== 0) return true;
  }
  return false;
}

export default class Spectrogram {
  constructor(chipCore, audioCtx, sourceNode, freqCanvas, specCanvas, pianoKeysImage, minDb = -90, maxDb = -30) {
    autoBind(this);

    // Constant Q setup
    this.core = chipCore;
    const db = 32;
    const supersample = 0;
    const cqtBins = freqCanvas.width;
    //                MIDI note  16 ==   20.60 hz
    // Piano key  1 = MIDI note  21 ==   27.50 hz
    // Piano key 88 = MIDI note 108 == 4186.01 hz
    //                MIDI note 127 == 12543.8 hz
    const fMin = 25.95;
    const fMax = 4504.0;
    const cqtSize = this.core._cqt_init(audioCtx.sampleRate, cqtBins, db, fMin, fMax, supersample);
    if (!cqtSize) {
      console.error('Error initializing constant Q transform. Constant Q will be disabled.');
    } else {
      this.cqtFreqs = Array(cqtBins).fill().map((_, i) => this.core._cqt_bin_to_freq(i));
      _aWeightingLUT = this.cqtFreqs.map(f => 0.5 + 0.5 * _getAWeighting(f));
    }
    this.cqtSize = cqtSize;
    this.dataPtr = this.core._malloc(cqtSize * 4);
    this.dataHeap = null;

    this.paused = true;
    this.rafId = null;
    this.lastFrameTime = null;
    this.scrollAccum = 0;
    this.specSpeed = 2;
    this.mode = MODE_LINEAR;
    this.weighting = WEIGHTING_NONE;

    this.analyserNode = audioCtx.createAnalyser();
    sourceNode.connect(this.analyserNode);

    this.analyserNode.minDecibels = minDb;
    this.analyserNode.maxDecibels = maxDb;
    this.analyserNode.smoothingTimeConstant = 0.0;
    this.analyserNode.fftSize = this.fftSize = 2048;

    this.byteFrequencyData = new Uint8Array(this.analyserNode.frequencyBinCount);

    this.freqCanvas = freqCanvas;
    this.specCanvas = specCanvas;
    this.lineCanvas = document.createElement('canvas');
    this.lineCanvas.width = this.specCanvas.width;
    this.lineCanvas.height = 1;

    this.freqCtx = this.freqCanvas.getContext('2d', {alpha: false});
    this.specCtx = this.specCanvas.getContext('2d', {alpha: false});
    this.specCtx.imageSmoothingEnabled = false;
    this.lineCtx = this.lineCanvas.getContext('2d', {alpha: false});

    this.freqImageData = this.freqCtx.createImageData(this.freqCanvas.width, this.freqCanvas.height);
    this.freqU32 = new Uint32Array(this.freqImageData.data.buffer);
    this.lineImageData = this.lineCtx.createImageData(this.lineCanvas.width, 1);
    this.lineU32 = new Uint32Array(this.lineImageData.data.buffer);
    this.updateLogBinLUT();

    this.pianoKeysImage = pianoKeysImage;
  }

  setPaused(paused) {
    this.paused = paused;
    if (paused) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this.lastFrameTime = null;
      this.scrollAccum = 0;
    } else if (this.rafId === null) {
      this.rafId = requestAnimationFrame(this.updateFrame);
    }
  }

  setMode(mode) {
    this.mode = mode;
    if (mode === MODE_CONSTANT_Q) {
      this.analyserNode.fftSize = this.cqtSize || 2048;
    } else {
      this.analyserNode.fftSize = this.fftSize;
    }
  }

  updateLogBinLUT() {
    const bins = this.fftSize / 2;
    const canvasWidth = this.freqCanvas.width;
    const logmax = Math.log(bins);
    const lut = new Int16Array(bins + 1);
    for (let i = 0; i <= bins; i++) {
      const x = (Math.log(i + 1) / logmax) * canvasWidth | 0;
      lut[i] = x < canvasWidth ? x : canvasWidth;
    }
    this.logBinX = lut;
  }

  setFFTSize(size) {
    this.fftSize = size;
    if (this.mode !== MODE_CONSTANT_Q) {
      this.analyserNode.fftSize = size;
    }
    const bins = size / 2;
    if (this.byteFrequencyData.length < bins) {
      this.byteFrequencyData = new Uint8Array(bins);
    }
    this.updateLogBinLUT();
  }

  setWeighting(mode) {
    this.weighting = mode;
  }

  setSpeed(speed) {
    this.specSpeed = speed;
    this.scrollAccum = 0;
  }

  updateFrame(timestamp) {
    this.rafId = null;
    if (this.paused) return;
    this.rafId = requestAnimationFrame(this.updateFrame);

    const now = typeof timestamp === 'number' ? timestamp : performance.now();
    const dt = this.lastFrameTime === null
      ? REF_FRAME_MS
      : Math.min(MAX_FRAME_DT_MS, Math.max(0, now - this.lastFrameTime));
    this.lastFrameTime = now;

    // Normalize scroll speed to a 60 fps reference while always stepping by an
    // integer number of pixels. Error-diffusing around 0 avoids 1/3px judder
    // from minor rAF jitter at 60 Hz while matching speed across 30/60/120+ Hz.
    this.scrollAccum += this.specSpeed * (dt / REF_FRAME_MS);
    const shift = Math.round(this.scrollAccum);
    this.scrollAccum -= shift;

    const fqHeight = this.freqCanvas.height;
    const canvasWidth = this.freqCanvas.width;
    const hCoeff = fqHeight / 256.0;
    const data = this.byteFrequencyData;
    const analyserNode = this.analyserNode;
    const freqU32 = this.freqU32;
    const lineU32 = this.lineU32;

    freqU32.fill(BLACK_U32);
    if (shift > 0) {
      lineU32.fill(SPEC_BG_U32);
    }

    const _start = performance.now();
    const bins = this.fftSize / 2;

    if (this.mode === MODE_LINEAR) {
      analyserNode.getByteFrequencyData(data);
      const limit = bins < canvasWidth ? bins : canvasWidth;
      for (let x = 0; x < limit; ++x) {
        const val = data[x];
        const color = COLOR_LUT_U32[val];
        const h = val * hCoeff | 0;
        for (let y = fqHeight - h; y < fqHeight; y++) {
          freqU32[y * canvasWidth + x] = color;
        }
        if (shift > 0) {
          lineU32[x] = color;
        }
      }
    } else if (this.mode === MODE_LOG) {
      analyserNode.getByteFrequencyData(data);
      const logBinX = this.logBinX;
      for (let i = 0; i < bins; i++) {
        const x = logBinX[i];
        const xEnd = logBinX[i + 1];
        if (xEnd <= x) continue;
        const val = data[i];
        const h = (val * hCoeff) | 0;
        const color = COLOR_LUT_U32[val];
        for (let y = fqHeight - h; y < fqHeight; y++) {
          const rowOffset = y * canvasWidth;
          for (let col = x; col < xEnd; col++) {
            freqU32[rowOffset + col] = color;
          }
        }
        if (shift > 0) {
          for (let col = x; col < xEnd; col++) {
            lineU32[col] = color;
          }
        }
      }
    } else if (this.mode === MODE_CONSTANT_Q && this.cqtSize) {
      if (!this.dataHeap || this.dataHeap.buffer !== this.core.HEAPF32.buffer) {
        this.dataHeap = new Float32Array(this.core.HEAPF32.buffer, this.dataPtr, this.cqtSize);
      }
      const dataHeap = this.dataHeap;
      analyserNode.getFloatTimeDomainData(dataHeap);
      if (_hasSignal(dataHeap)) {
        this.core._cqt_calc(this.dataPtr, this.dataPtr);
        this.core._cqt_render_line(this.dataPtr);
        // copy output to pixel buffers
        const useAWeighting = this.weighting === WEIGHTING_A;
        for (let x = 0; x < canvasWidth; x++) {
          const weighting = useAWeighting ? _aWeightingLUT[x] : 1;
          const raw = 255 * weighting * dataHeap[x] | 0;
          const val = raw < 0 ? 0 : raw > 255 ? 255 : raw;
          const h = val * hCoeff | 0;
          const color = COLOR_LUT_U32[val];
          for (let y = fqHeight - h; y < fqHeight; y++) {
            freqU32[y * canvasWidth + x] = color;
          }
          if (shift > 0) {
            lineU32[x] = color;
          }
        }
      }
    }

    const _middle = performance.now();

    this.freqCtx.putImageData(this.freqImageData, 0, 0);

    if (shift > 0) {
      const specHeight = this.specCanvas.height;
      const drawHeight = shift < specHeight ? shift : specHeight;
      this.lineCtx.putImageData(this.lineImageData, 0, 0);
      if (shift < specHeight) {
        this.specCtx.drawImage(
          this.specCanvas,
          0, 0, canvasWidth, specHeight - shift,
          0, shift, canvasWidth, specHeight - shift,
        );
      }
      this.specCtx.drawImage(
        this.lineCanvas,
        0, 0, canvasWidth, 1,
        0, 0, canvasWidth, drawHeight,
      );
    }

    const _end = performance.now();

    if (_debug) {
      _calcTime += _middle - _start;
      _totalTime += _end - _start;
      _timeCount++;
      if (_timeCount >= 200) {
        console.log(
          '[Viz] %s ms analysis, %s ms total (%s fps) (%s% utilization)',
          (_calcTime / _timeCount).toFixed(2),
          (_totalTime / _timeCount).toFixed(2),
          (1000 * _timeCount / (_start - _lastTime)).toFixed(1),
          (100 * _totalTime / (_end - _lastTime)).toFixed(1),
        );
        _calcTime = 0;
        _timeCount = 0;
        _totalTime = 0;
        _lastTime = _start;
      }
    }
  }
}

// getFloatTimeDomainData polyfill for Safari
if (global.AnalyserNode && !global.AnalyserNode.prototype.getFloatTimeDomainData) {
  var uint8 = new Uint8Array(32768);
  global.AnalyserNode.prototype.getFloatTimeDomainData = function(array) {
    this.getByteTimeDomainData(uint8);
    for (var i = 0, imax = array.length; i < imax; i++) {
      array[i] = (uint8[i] - 128) * 0.0078125;
    }
  };
}
