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

    const rgb = [0, 1, 2].map(channel => {
      const v = interpolate(localT, p0[channel], p1[channel], p2[channel], p3[channel]);
      return Math.round(Math.max(0, Math.min(255, v)));
    });

    return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
  };
};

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
const COLOR_LUT = Array.from({ length: 256 }, (_, i) => colorMap(i));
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
    this.tempCanvas = document.createElement('canvas');
    this.tempCanvas.width = this.specCanvas.width;
    this.tempCanvas.height = this.specCanvas.height;

    this.freqCtx = this.freqCanvas.getContext('2d', {alpha: false});
    this.specCtx = this.specCanvas.getContext('2d', {alpha: false});
    this.tempCtx = this.tempCanvas.getContext('2d', {alpha: false});

    this.pianoKeysImage = pianoKeysImage;
    this.lastData = [];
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

  setFFTSize(size) {
    this.fftSize = size;
    this.analyserNode.fftSize = size;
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
    const freqCtx = this.freqCtx;
    //const specCtx = this.specCtx;
    const tempCtx = this.tempCtx;
    freqCtx.fillStyle = 'black';
    freqCtx.fillRect(0, 0, this.freqCanvas.width, this.freqCanvas.height);
    if (shift > 0) {
      tempCtx.fillStyle = '#000033';
      tempCtx.fillRect(0, 0, this.tempCanvas.width, shift);
    }
    const _start = performance.now();
    const dataHeap = new Float32Array(this.core.HEAPF32.buffer, this.dataPtr, this.cqtSize);
    const bins = this.fftSize / 2;

    if (this.mode === MODE_LINEAR) {
      analyserNode.getByteFrequencyData(data);
      for (let x = 0; x < bins && x < canvasWidth; ++x) {
        const val = data[x];
        const style = COLOR_LUT[val];
        const h =     val * hCoeff | 0;
        freqCtx.fillStyle = style;
        freqCtx.fillRect(x, fqHeight - h, 1, h);
        if (shift > 0) {
          tempCtx.fillStyle = style;
          tempCtx.fillRect(x, 0, 1, shift);
        }
      }
    } else if (this.mode === MODE_LOG) {
      analyserNode.getByteFrequencyData(data);
      const logmax = Math.log(bins);
      for (let i = 0; i < bins; i++) {
        const x =        (Math.log(i + 1) / logmax) * canvasWidth | 0;
        const binWidth = (Math.log(i + 2) / logmax) * canvasWidth - x | 0;
        const val =      data[i] || 0;
        const h =        (val * hCoeff) | 0;
        const style =    COLOR_LUT[val];
        freqCtx.fillStyle = style;
        freqCtx.fillRect(x, fqHeight - h, binWidth, h);
        if (shift > 0) {
          tempCtx.fillStyle = style;
          tempCtx.fillRect(x, 0, binWidth, shift);
        }
      }
    } else if (this.mode === MODE_CONSTANT_Q) {
      analyserNode.getFloatTimeDomainData(dataHeap);
      if (!dataHeap.every(n => n === 0)) {
        this.core._cqt_calc(this.dataPtr, this.dataPtr);
        this.core._cqt_render_line(this.dataPtr);
        // copy output to canvas
        for (let x = 0; x < canvasWidth; x++) {
          const weighting = this.weighting === WEIGHTING_A ? _aWeightingLUT[x] : 1;
          const raw = 255 * weighting * dataHeap[x] | 0;
          const val = raw < 0 ? 0 : raw > 255 ? 255 : raw;
          const h = val * hCoeff | 0;
          const style = COLOR_LUT[val];
          freqCtx.fillStyle = style;
          freqCtx.fillRect(x, fqHeight - h, 1, h);
          if (shift > 0) {
            tempCtx.fillStyle = style;
            tempCtx.fillRect(x, 0, 1, shift);
          }
        }
      }
    }

    const _middle = performance.now();

    if (shift > 0) {
      // translate the transformation matrix. subsequent draws happen in this frame
      tempCtx.translate(0, shift);
      // draw the copied image
      tempCtx.drawImage(this.tempCanvas, 0, 0);
      // reset the transformation matrix
      tempCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.specCtx.drawImage(this.tempCanvas, 0, 0);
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
