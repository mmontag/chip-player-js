/**
 * Hermetic & Idempotent Mobile Phone Ringtones Importer
 *
 * Reads the pristine 3.onj.me Phonetones archive according to the opt-in table in
 * scripts/ringtones-config.js, filters out non-musical SFX / alerts / regional spam,
 * runs strictly per-manufacturer 3-stage fuzzy deduplication (MD5 -> Melodic
 * Fingerprint -> Normalized Title), picks the richest polyphonic MIDI arrangement
 * and cleanest title per song, assigns tracks to chronological featured-model
 * subfolders (or manufacturer root), writes per-folder index.json provenance, and
 * atomically swaps into the Chip Archive catalog.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { Command } = require('commander');
const chalk = require('chalk');
const MIDIFile = require('midifile');
const {
  DEFAULT_SOURCE,
  DEFAULT_TARGET,
  GLOBAL_FILTERS,
  OPT_IN_COLLECTIONS,
  FORCE_INCLUDE,
  FORCE_EXCLUDE,
} = require('./ringtones-config');

const program = new Command();

program
  .name('build-ringtones')
  .description('Imports, filters, and fuzzily deduplicates mobile phone MIDI ringtones from 3.onj.me into Chip Archive.')
  .option('-s, --source <path>', 'Path to 3.onj.me unzipped source directory', DEFAULT_SOURCE)
  .option('-t, --target <path>', 'Path to target catalog directory', DEFAULT_TARGET)
  .option('-d, --dry-run', 'Preview plan and statistics without writing files', false)
  .option('-v, --verbose', 'Verbose output including featured folder breakdown and sample merges', false)
  .option('-f, --filter <regex>', 'Process only target collections matching regex', '')
  .option('--report <path>', 'Write detailed JSON build report to path', '')
  .parse(process.argv);

const options = program.opts();

// --- Naming & Normalization Helpers ---

const GENERIC_TITLE_RE = /^(?:message|msg|sms|mms|alert|alarm|clock(?:[\s_-]*alert)?|beep|tone|ring|ringer|ringtone|ring[\s_-]*tone|midi[\s_-]*ring|sound|keypad|key|power|startup|shutdown|camera|shutter|calendar|reminder|notify|notifier|notification|melody|midi|mid|mus|std|pattern|track|song|music|audio|demo|sample|default|tune|poly|file|chime|bell|buzz|phone|call|vibrate|vibra|rt)[\s_-]*\d*$/i;
const PURE_NUMERIC_RE = /^(?:[a-z]{0,2}[\s_-]*)?\d{2,}(?:[\s_-]*\d+)*$/i;
const MODEL_SERIAL_RE = /^[a-z]{1,4}\d{3,}[a-z]?[\s_-]*\d+$/i; // e.g. A120_51, T719_214, AD2535_49, cdm8600_14

const LOWERCASE_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'into',
  'of', 'on', 'or', 'the', 'to', 'up', 'via', 'with',
]);

const PRESERVE_ACRONYMS = new Set([
  'ASAP', 'NYC', 'LA', 'DJ', 'FM', 'AM', 'TV', 'VIP', 'UK', 'USA', 'US',
  'CD', 'BPM', 'MIDI', 'GM', 'GS', 'XG', 'II', 'III', 'IV', 'VI', 'VII', 'VIII',
  'LG', 'SMS', 'MMS', 'GPS', 'HQ', 'PC', 'SFX', 'UFO', 'SOS', 'OK', 'R&B', 'RnB',
]);

function matchesAny(value, matchers) {
  if (!matchers || matchers.length === 0) return false;
  for (const m of matchers) {
    if (m instanceof RegExp) {
      if (m.test(value)) return true;
    } else if (typeof m === 'string') {
      if (value.toLowerCase() === m.toLowerCase()) return true;
    }
  }
  return false;
}

function sanitizeFilename(name) {
  if (!name) return '';
  return name
    .replace(/[/\\:*?"<>|]/g, (match) => {
      switch (match) {
        case ':': return ' -';
        case '/': return ' -';
        case '\\': return ' -';
        case '?': return '';
        case '*': return '+';
        case '"': return "'";
        case '<': return '(';
        case '>': return ')';
        case '|': return ' -';
        default: return '_';
      }
    })
    .replace(/\s+/g, ' ')
    .replace(/\.+$/, '')
    .trim();
}

function stripTitleNoise(rawBase) {
  let s = rawBase.trim();
  let strippedNoise = false;

  // Strip leading track numbers like "01 ", "03_", "01 - ", "01. " when followed by a letter
  const afterLeadNum = s.replace(/^\d{1,3}[\s._-]+(?=[a-zA-Z])/, '');
  if (afterLeadNum !== s) {
    s = afterLeadNum;
    strippedNoise = true;
  }

  // Strip known manufacturer/pack/genre filename prefixes
  const afterPrefix = s.replace(/^(?:Tune|MH|Ringtone|Ring|rt)_+(?=[a-zA-Z])/i, '')
    .replace(/^(?:dance|rock|urban|world|breaks|pop|jazz|classic|classical|hiphop|techno|ambient|latin|retro|club)-(?=[a-zA-Z]{3,})/i, '');
  if (afterPrefix !== s) {
    s = afterPrefix;
    strippedNoise = true;
  }

  // Strip trailing distributor/model/format noise tags (must be delimiter-separated, except "(2)")
  const suffixRe = /(?:[\s_-]+(?:mobilehits|soundonweb|k300|p800|t300|t610|mid|midi|rt|poly|\d+poly|short|long|alt|v\d+)|\s*\(\d+\))$/i;
  while (suffixRe.test(s)) {
    const next = s.replace(suffixRe, '').trim();
    if (!next || next === s) break;
    s = next;
    strippedNoise = true;
  }

  return { cleaned: s, strippedNoise };
}

function isGenericOrNumeric(rawBase) {
  const b = rawBase.trim();
  if (!b || b.length < 2) return true;
  if (PURE_NUMERIC_RE.test(b)) return true;
  if (MODEL_SERIAL_RE.test(b)) return true;
  if (GENERIC_TITLE_RE.test(b)) return true;
  const { cleaned } = stripTitleNoise(b);
  if (!cleaned || cleaned.length < 2) return true;
  if (PURE_NUMERIC_RE.test(cleaned) || MODEL_SERIAL_RE.test(cleaned) || GENERIC_TITLE_RE.test(cleaned)) {
    return true;
  }
  if (/^(?:message|msg|sms|mms|alarm|alert|clock|calendar|notifier|notification|startup|shutdown|power|keypad|beep|tone|ring|ringer|ringtone|midi[\s_-]*ring|melody|mus|pattern|sound)\b/i.test(cleaned) && /\d+$/.test(cleaned)) {
    return true;
  }
  return false;
}

function normalizeTitleKey(rawBase) {
  const { cleaned } = stripTitleNoise(rawBase);
  return cleaned.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function formatDisplayTitle(rawBase) {
  let { cleaned } = stripTitleNoise(rawBase);

  // Convert " _ " (sanitized ampersand in Motorola/Nokia filenames like "Bits _ Bytes") to " & "
  cleaned = cleaned.replace(/\s+_\s+/g, ' & ');
  // Convert remaining underscores to spaces
  cleaned = cleaned.replace(/_+/g, ' ');
  // Split CamelCase words: "CallMeASAP" -> "Call Me ASAP", "AssemblyLine" -> "Assembly Line"
  cleaned = cleaned
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();

  // Apply clean Title Case while preserving acronyms and intentional casing
  const words = cleaned.split(' ');
  const formatted = words.map((word, idx) => {
    if (!word) return word;
    const upper = word.toUpperCase();
    if (PRESERVE_ACRONYMS.has(upper)) {
      return upper === 'RNB' ? 'RnB' : upper;
    }
    const lower = word.toLowerCase();
    if (idx > 0 && idx < words.length - 1 && LOWERCASE_WORDS.has(lower)) {
      return lower;
    }
    // Preserve hyphenated sub-words (e.g. "Fast-Flying", "Hip-Hop")
    if (word.includes('-')) {
      return word
        .split('-')
        .map((part) => {
          if (!part) return part;
          if (PRESERVE_ACRONYMS.has(part.toUpperCase())) return part.toUpperCase();
          return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
        })
        .join('-');
    }
    // Preserve contractions like "Don't", "Rock'n'Roll"
    if (/^[a-zA-Z]+'[a-zA-Z]+$/.test(word)) {
      const [head, tail] = word.split("'");
      return head.charAt(0).toUpperCase() + head.slice(1).toLowerCase() + "'" + tail.toLowerCase();
    }
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  });

  return sanitizeFilename(formatted.join(' '));
}

function chooseBestDisplayTitle(occurrences, excludeFilenameRegex) {
  // Count frequency of each normalized raw form, preferring real non-generic titles
  const candidateStats = new Map();

  for (const occ of occurrences) {
    if (isGenericOrNumeric(occ.rawBase)) continue;
    if (excludeFilenameRegex && excludeFilenameRegex.test(occ.rawBase.trim())) continue;

    const display = formatDisplayTitle(occ.rawBase);
    if (!display || display.length < 2) continue;

    const { strippedNoise } = stripTitleNoise(occ.rawBase);
    const hasSpaces = occ.rawBase.includes(' ');
    const isMixedCase = /[a-z]/.test(occ.rawBase) && /[A-Z]/.test(occ.rawBase);
    const hasUnderscore = occ.rawBase.includes('_');
    const cleanScore =
      (strippedNoise ? 0 : 12) +
      (hasSpaces ? 8 : 0) +
      (isMixedCase ? 6 : 0) +
      (hasUnderscore ? -4 : 0) -
      Math.max(0, display.length - 36) * 0.5;

    const key = display.toLowerCase();
    if (!candidateStats.has(key)) {
      candidateStats.set(key, { display, count: 0, bestCleanScore: cleanScore });
    }
    const stat = candidateStats.get(key);
    stat.count++;
    if (cleanScore > stat.bestCleanScore) {
      stat.bestCleanScore = cleanScore;
      stat.display = display;
    }
  }

  if (candidateStats.size === 0) return null;

  const ranked = [...candidateStats.values()].sort((a, b) => {
    const scoreA = a.bestCleanScore + Math.log2(a.count + 1) * 10;
    const scoreB = b.bestCleanScore + Math.log2(b.count + 1) * 10;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.display.localeCompare(b.display);
  });

  return ranked[0].display;
}

// --- MIDI Parsing & Melodic Fingerprinting ---

function analyzeMidiBuffer(buf) {
  let mf;
  try {
    mf = new MIDIFile(buf);
  } catch (err) {
    return { ok: false, reason: 'parse_error' };
  }

  let events;
  try {
    events = mf.getMidiEvents();
  } catch (err) {
    return { ok: false, reason: 'events_error' };
  }

  let noteOns = 0;
  let maxTimeMs = 0;
  let activeNotes = 0;
  let maxPolyphony = 0;
  const pitches = new Set();
  const channels = new Set();
  const programs = new Set();
  // Quantized non-drum onsets (40ms buckets, top pitch per onset) for melodic fingerprint
  const onsets = [];

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.playTime > maxTimeMs) maxTimeMs = ev.playTime;

    if (ev.subtype === 9 && ev.param2 > 0) {
      noteOns++;
      pitches.add(ev.param1);
      channels.add(ev.channel);
      activeNotes++;
      if (activeNotes > maxPolyphony) maxPolyphony = activeNotes;

      if (ev.channel !== 9) {
        const bucket = Math.round(ev.playTime / 40);
        if (onsets.length > 0 && onsets[onsets.length - 1].b === bucket) {
          if (ev.param1 > onsets[onsets.length - 1].p) {
            onsets[onsets.length - 1].p = ev.param1;
          }
        } else {
          onsets.push({ b: bucket, p: ev.param1 });
        }
      }
    } else if (ev.subtype === 8 || (ev.subtype === 9 && ev.param2 === 0)) {
      if (activeNotes > 0) activeNotes--;
    } else if (ev.subtype === 12) {
      programs.add(ev.param1);
    }
  }

  const durationSec = maxTimeMs / 1000;

  // Build high-entropy, transposition- & tempo-invariant melodic fingerprint:
  // Collapse consecutive repeated pitches so ostinato/repeated-note intros never
  // produce low-entropy "0,0,0,0..." collisions across unrelated tracks.
  const melodicPitches = [];
  for (let i = 0; i < onsets.length && melodicPitches.length < 32; i++) {
    const p = onsets[i].p;
    if (melodicPitches.length === 0 || melodicPitches[melodicPitches.length - 1] !== p) {
      melodicPitches.push(p);
    }
  }

  const intervals = [];
  for (let i = 1; i < melodicPitches.length && intervals.length < 16; i++) {
    intervals.push(melodicPitches[i] - melodicPitches[i - 1]);
  }
  const uniqueIntervals = new Set(intervals).size;
  const pitchSpan = melodicPitches.length > 0
    ? Math.max(...melodicPitches) - Math.min(...melodicPitches)
    : 0;
  const melodicFingerprint = (intervals.length >= 14 && uniqueIntervals >= 6 && pitchSpan >= 7)
    ? intervals.slice(0, 16).join(',')
    : null;

  return {
    ok: true,
    size: buf.length,
    tracks: mf.header.getTracksCount(),
    durationSec,
    noteOns,
    uniquePitches: pitches.size,
    channels: channels.size,
    uniquePrograms: programs.size,
    maxPolyphony,
    noteDensity: durationSec > 0 ? noteOns / durationSec : 0,
    melodicFingerprint,
  };
}

function scoreCandidate(md5Group) {
  const m = md5Group.metrics;
  const polyScore = m.channels * 15 + m.uniquePrograms * 8 + Math.min(m.maxPolyphony, 24) * 4;
  const musicScore = Math.min(m.durationSec, 45) * 2 + Math.log2(m.noteOns + 1) * 10 + m.uniquePitches * 1.5;
  // Penalize anomalous note-spam dumps (e.g. > 50 notes/sec)
  const densityPenalty = m.noteDensity > 50 ? (m.noteDensity - 50) * 3 : 0;
  const allPrototype = md5Group.occurrences.every((o) => o.isPrototype);
  const modelBonus = allPrototype ? -5 : 0;
  return polyScore + musicScore - densityPenalty + modelBonus;
}

// --- Disjoint Set (Union-Find) ---

class UnionFind {
  constructor(n) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(i) {
    while (this.parent[i] !== i) {
      this.parent[i] = this.parent[this.parent[i]];
      i = this.parent[i];
    }
    return i;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

// --- Scanning & Per-Collection Processing ---

function isForceExcluded(relPath, target, displayTitle) {
  for (const rule of FORCE_EXCLUDE) {
    if (rule instanceof RegExp) {
      if (rule.test(relPath)) return true;
    } else if (rule && typeof rule === 'object') {
      if (rule.target && rule.target.toLowerCase() !== target.toLowerCase()) continue;
      if (rule.title instanceof RegExp && displayTitle && rule.title.test(displayTitle)) return true;
      if (typeof rule.title === 'string' && displayTitle && displayTitle.toLowerCase() === rule.title.toLowerCase()) return true;
    }
  }
  return false;
}

function scanCollection(collection, sourceRoot) {
  const filters = { ...GLOBAL_FILTERS, ...(collection.filters || {}) };
  const excludeRegional = collection.excludeRegionalModels !== false;
  const includeSpecialSet = new Set((collection.includeSpecial || []).map((s) => s.toLowerCase()));

  const stats = {
    target: collection.target,
    rawMidis: 0,
    unsyncedRsls: 0,
    skippedModel: 0,
    skippedSfxDir: 0,
    skippedTiny: 0,
    skippedParseErr: 0,
    skippedNonMusical: 0,
    skippedGenericOnly: 0,
    skippedForceExcluded: 0,
    passedMusicalGate: 0,
    uniqueMd5: 0,
    afterFpDedup: 0,
    finalTracks: 0,
    featuredCounts: {},
    rootCount: 0,
    sampleMerges: [],
  };

  // md5 -> { md5, metrics, bestFilePath, bestModel, bestRelPath, occurrences: [...] }
  const md5Map = new Map();

  for (const srcRel of collection.sources) {
    const srcAbs = path.join(sourceRoot, srcRel);
    if (!fs.existsSync(srcAbs)) {
      console.warn(chalk.yellow(`  ! Source path missing, skipping: ${srcRel}`));
      continue;
    }

    const isNestedPack = srcRel.includes('/');

    function walkModelDir(dir, modelName, subParts, isSpecial) {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walkModelDir(full, modelName, [...subParts, ent.name], isSpecial);
          continue;
        }

        const lower = ent.name.toLowerCase();
        if (/\.midi?\.rsls[a-z]?$/.test(lower)) {
          stats.unsyncedRsls++;
          continue;
        }
        if (!lower.endsWith('.mid') && !lower.endsWith('.midi')) continue;

        stats.rawMidis++;

        const subPath = subParts.join('/');
        if (subPath && filters.excludeDirRegex.test(subPath)) {
          stats.skippedSfxDir++;
          continue;
        }

        const relFromSource = path.relative(sourceRoot, full);
        if (isForceExcluded(relFromSource, collection.target, null)) {
          stats.skippedForceExcluded++;
          continue;
        }

        const st = fs.statSync(full);
        if (st.size < filters.minSizeBytes) {
          stats.skippedTiny++;
          continue;
        }

        const buf = fs.readFileSync(full);
        const md5 = crypto.createHash('md5').update(buf).digest('hex');

        const rawBase = ent.name.replace(/\.midi?$/i, '');
        const isPrototype = /prototype/i.test(modelName);
        const occ = {
          model: modelName,
          rawBase,
          relPath: relFromSource,
          filePath: full,
          isSpecial,
          isPrototype,
        };

        // Stage 1: Exact MD5 collapse (avoid re-parsing identical buffers!)
        if (md5Map.has(md5)) {
          const existing = md5Map.get(md5);
          if (existing.rejected) {
            stats[existing.rejectReason]++;
            continue;
          }
          stats.passedMusicalGate++;
          existing.occurrences.push(occ);
          // Prefer a standard (non-prototype, non-special) representative source path
          if ((existing.bestIsPrototype && !isPrototype) || (existing.bestIsSpecial && !isSpecial)) {
            existing.bestFilePath = full;
            existing.bestModel = modelName;
            existing.bestRelPath = relFromSource;
            existing.bestIsPrototype = isPrototype;
            existing.bestIsSpecial = isSpecial;
          }
          continue;
        }

        const metrics = analyzeMidiBuffer(buf);
        if (!metrics.ok) {
          stats.skippedParseErr++;
          md5Map.set(md5, { rejected: true, rejectReason: 'skippedParseErr' });
          continue;
        }

        if (
          metrics.durationSec < filters.minDurationSec ||
          metrics.durationSec > filters.maxDurationSec ||
          metrics.noteOns < filters.minNoteOns ||
          metrics.uniquePitches < filters.minUniquePitches
        ) {
          stats.skippedNonMusical++;
          md5Map.set(md5, { rejected: true, rejectReason: 'skippedNonMusical' });
          continue;
        }

        stats.passedMusicalGate++;
        md5Map.set(md5, {
          rejected: false,
          md5,
          metrics,
          bestFilePath: full,
          bestModel: modelName,
          bestRelPath: relFromSource,
          bestIsPrototype: isPrototype,
          bestIsSpecial: isSpecial,
          occurrences: [occ],
        });
      }
    }

    if (isNestedPack) {
      // Treat leaf folder name of the cherry-picked pack as the model identifier
      const packName = path.basename(srcRel);
      walkModelDir(srcAbs, packName, [], false);
    } else {
      // Top-level manufacturer directory: immediate child folders are phone models
      const modelEntries = fs.readdirSync(srcAbs, { withFileTypes: true });
      for (const ent of modelEntries) {
        if (ent.name.startsWith('.')) continue;
        const modelAbs = path.join(srcAbs, ent.name);
        if (!ent.isDirectory()) continue;

        const modelName = ent.name;
        const isSpecial = modelName.startsWith('!');

        if (isSpecial) {
          if (!includeSpecialSet.has(modelName.toLowerCase())) {
            stats.skippedModel++;
            continue;
          }
        } else {
          if (collection.includeModels && collection.includeModels.length > 0) {
            if (!matchesAny(modelName, collection.includeModels)) {
              stats.skippedModel++;
              continue;
            }
          }
          if (excludeRegional && filters.excludeRegionalCarrierModelRegex.test(modelName)) {
            stats.skippedModel++;
            continue;
          }
          if (collection.excludeModels && matchesAny(modelName, collection.excludeModels)) {
            stats.skippedModel++;
            continue;
          }
        }

        walkModelDir(modelAbs, modelName, [], isSpecial);
      }
    }
  }

  // Filter to accepted MD5 groups
  const groups = [];
  for (const entry of md5Map.values()) {
    if (!entry.rejected) groups.push(entry);
  }
  stats.uniqueMd5 = groups.length;

  // Stage 2: Strictly Per-Manufacturer Melodic Fingerprint Union-Find
  const uf = new UnionFind(groups.length);
  const fpIndex = new Map();

  for (let i = 0; i < groups.length; i++) {
    const fp = groups[i].metrics.melodicFingerprint;
    if (!fp) continue;
    if (fpIndex.has(fp)) {
      uf.union(fpIndex.get(fp), i);
    } else {
      fpIndex.set(fp, i);
    }
  }

  const fpClusterRoots = new Set();
  for (let i = 0; i < groups.length; i++) fpClusterRoots.add(uf.find(i));
  stats.afterFpDedup = fpClusterRoots.size;

  // Stage 3: Strictly Per-Manufacturer Normalized Non-Generic Title Union-Find
  const titleIndex = new Map();
  for (let i = 0; i < groups.length; i++) {
    const seenKeys = new Set();
    for (const occ of groups[i].occurrences) {
      if (isGenericOrNumeric(occ.rawBase)) continue;
      if (filters.excludeFilenameRegex.test(occ.rawBase.trim())) continue;
      const tKey = normalizeTitleKey(occ.rawBase);
      if (!tKey || tKey.length < 2 || seenKeys.has(tKey)) continue;
      seenKeys.add(tKey);

      if (titleIndex.has(tKey)) {
        uf.union(titleIndex.get(tKey), i);
      } else {
        titleIndex.set(tKey, i);
      }
    }
  }

  // Gather final clusters
  const clusterMap = new Map();
  for (let i = 0; i < groups.length; i++) {
    const root = uf.find(i);
    if (!clusterMap.has(root)) clusterMap.set(root, []);
    clusterMap.get(root).push(groups[i]);
  }

  // Score best MIDI, pick clean title, and assign featured model folder
  const plannedTracks = [];

  for (const members of clusterMap.values()) {
    const allOccurrences = [];
    const allModels = new Set();
    let totalRawOccurrences = 0;

    for (const g of members) {
      for (const occ of g.occurrences) {
        allOccurrences.push(occ);
        allModels.add(occ.model);
        totalRawOccurrences++;
      }
    }

    const displayTitle = chooseBestDisplayTitle(allOccurrences, filters.excludeFilenameRegex);
    if (!displayTitle) {
      stats.skippedGenericOnly++;
      continue;
    }

    // Pick highest-scoring MIDI arrangement
    let bestGroup = members[0];
    let bestScore = scoreCandidate(bestGroup);
    for (let i = 1; i < members.length; i++) {
      const s = scoreCandidate(members[i]);
      if (
        s > bestScore ||
        (s === bestScore && members[i].metrics.size > bestGroup.metrics.size) ||
        (s === bestScore && members[i].metrics.size === bestGroup.metrics.size && members[i].bestRelPath < bestGroup.bestRelPath)
      ) {
        bestGroup = members[i];
        bestScore = s;
      }
    }

    if (isForceExcluded(bestGroup.bestRelPath, collection.target, displayTitle)) {
      stats.skippedForceExcluded++;
      continue;
    }

    // Record sample cross-title / multi-variant merges for verbose logging
    if (stats.sampleMerges.length < 10 && members.length > 1) {
      const distinctTitles = [...new Set(allOccurrences.map((o) => o.rawBase))];
      if (distinctTitles.length > 1) {
        stats.sampleMerges.push({
          chosenTitle: displayTitle,
          chosenModel: bestGroup.bestModel,
          variants: members.length,
          modelsCount: allModels.size,
          rawTitles: distinctTitles.slice(0, 5),
        });
      }
    }

    // First-appearance featured model folder assignment (chronological order in config)
    let featuredFolder = null;
    if (collection.featuredModels && collection.featuredModels.length > 0) {
      const modelList = [...allModels];
      for (const fm of collection.featuredModels) {
        if (modelList.some((m) => matchesAny(m, fm.match))) {
          featuredFolder = fm.folder;
          break;
        }
      }
    }

    plannedTracks.push({
      displayTitle,
      featuredFolder,
      srcFilePath: bestGroup.bestFilePath,
      sourceRelPath: bestGroup.bestRelPath,
      sourceModel: bestGroup.bestModel,
      allModels: [...allModels].sort(),
      seenOnModelsCount: allModels.size,
      variantsCollapsed: totalRawOccurrences,
      distinctMidiVersions: members.length,
      md5: bestGroup.md5,
      score: Math.round(bestScore * 10) / 10,
      durationSec: Math.round(bestGroup.metrics.durationSec * 10) / 10,
      channels: bestGroup.metrics.channels,
      noteOns: bestGroup.metrics.noteOns,
      uniquePitches: bestGroup.metrics.uniquePitches,
    });
  }

  // Handle FORCE_INCLUDE entries targeting this collection
  for (const fi of FORCE_INCLUDE) {
    if (fi.target.toLowerCase() !== collection.target.toLowerCase()) continue;
    const srcAbs = path.join(sourceRoot, fi.sourceRelPath);
    if (!fs.existsSync(srcAbs)) {
      console.warn(chalk.yellow(`  ! FORCE_INCLUDE file missing: ${fi.sourceRelPath}`));
      continue;
    }
    const buf = fs.readFileSync(srcAbs);
    const md5 = crypto.createHash('md5').update(buf).digest('hex');
    const metrics = analyzeMidiBuffer(buf);
    const rawBase = path.basename(fi.sourceRelPath).replace(/\.midi?$/i, '');
    const displayTitle = sanitizeFilename(fi.title || formatDisplayTitle(rawBase));
    const parts = fi.sourceRelPath.split('/');
    const sourceModel = parts[1] || parts[0];

    // Avoid duplicating if already present by MD5
    if (plannedTracks.some((t) => t.md5 === md5)) continue;

    plannedTracks.push({
      displayTitle,
      featuredFolder: fi.subfolder || null,
      srcFilePath: srcAbs,
      sourceRelPath: fi.sourceRelPath,
      sourceModel,
      allModels: [sourceModel],
      seenOnModelsCount: 1,
      variantsCollapsed: 1,
      distinctMidiVersions: 1,
      md5,
      score: 0,
      durationSec: metrics.ok ? Math.round(metrics.durationSec * 10) / 10 : 0,
      channels: metrics.ok ? metrics.channels : 0,
      noteOns: metrics.ok ? metrics.noteOns : 0,
      uniquePitches: metrics.ok ? metrics.uniquePitches : 0,
      forced: true,
    });
  }

  // Deterministic ordering & per-folder filename collision disambiguation
  plannedTracks.sort((a, b) => {
    const fa = a.featuredFolder || '';
    const fb = b.featuredFolder || '';
    if (fa !== fb) return fa.localeCompare(fb);
    if (a.displayTitle !== b.displayTitle) return a.displayTitle.localeCompare(b.displayTitle);
    return a.sourceRelPath.localeCompare(b.sourceRelPath);
  });

  const usedPerFolder = new Map();
  for (const track of plannedTracks) {
    const folderKey = track.featuredFolder || '';
    if (!usedPerFolder.has(folderKey)) usedPerFolder.set(folderKey, new Set());
    const used = usedPerFolder.get(folderKey);

    let candidate = `${track.displayTitle}.mid`;
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${track.displayTitle} (${suffix}).mid`;
      suffix++;
    }
    used.add(candidate.toLowerCase());
    track.targetFilename = candidate;
    track.relTargetPath = track.featuredFolder
      ? path.join(track.featuredFolder, candidate)
      : candidate;

    if (track.featuredFolder) {
      stats.featuredCounts[track.featuredFolder] = (stats.featuredCounts[track.featuredFolder] || 0) + 1;
    } else {
      stats.rootCount++;
    }
  }

  stats.finalTracks = plannedTracks.length;
  return { collection, stats, tracks: plannedTracks };
}

// --- Staging & Atomic Swap ---

function stageCollection(stagingRoot, plan) {
  const colDir = path.join(stagingRoot, plan.collection.target);
  fs.mkdirSync(colDir, { recursive: true });

  const indexFiles = {};

  for (const t of plan.tracks) {
    const destDir = t.featuredFolder ? path.join(colDir, t.featuredFolder) : colDir;
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }
    const destFile = path.join(destDir, t.targetFilename);
    fs.copyFileSync(t.srcFilePath, destFile);

    const relKey = t.featuredFolder ? `${t.featuredFolder}/${t.targetFilename}` : t.targetFilename;
    indexFiles[relKey] = {
      title: t.displayTitle,
      sourceModel: t.sourceModel,
      featuredFolder: t.featuredFolder,
      seenOnModelsCount: t.seenOnModelsCount,
      variantsCollapsed: t.variantsCollapsed,
      durationSec: t.durationSec,
      channels: t.channels,
      noteOns: t.noteOns,
      md5: t.md5,
      sourceRelPath: t.sourceRelPath,
    };
  }

  const indexData = {
    collection: plan.collection.target,
    trackCount: plan.tracks.length,
    featuredFolders: plan.stats.featuredCounts,
    rootCount: plan.stats.rootCount,
    files: indexFiles,
  };

  fs.writeFileSync(
    path.join(colDir, 'index.json'),
    JSON.stringify(indexData, null, 2),
    'utf8'
  );
}

function removeDirRecursive(dirPath) {
  execFileSync('rm', ['-rf', dirPath]);
}

function main() {
  console.log(chalk.cyan('----------------------------------------------------------------'));
  console.log(chalk.cyan('Mobile Phone Ringtones Catalog Builder (3.onj.me -> Chip Archive)'));
  console.log(chalk.cyan('----------------------------------------------------------------'));
  console.log(`Source:   ${chalk.bold(options.source)}`);
  console.log(`Target:   ${chalk.bold(options.target)}`);
  console.log(`Dry run:  ${options.dryRun ? chalk.yellow('YES') : chalk.green('NO')}`);
  if (options.filter) console.log(`Filter:   ${chalk.magenta(options.filter)}`);
  console.log('');

  if (!fs.existsSync(options.source)) {
    console.error(chalk.red(`Error: Source directory does not exist: ${options.source}`));
    process.exit(1);
  }

  const filterRe = options.filter ? new RegExp(options.filter, 'i') : null;
  const activeCollections = filterRe
    ? OPT_IN_COLLECTIONS.filter((c) => filterRe.test(c.target))
    : OPT_IN_COLLECTIONS;

  if (activeCollections.length === 0) {
    console.error(chalk.red(`Error: No collections in ringtones-config.js matched filter "${options.filter}"`));
    process.exit(1);
  }

  const plans = [];
  const totals = {
    rawMidis: 0,
    unsyncedRsls: 0,
    passedMusicalGate: 0,
    uniqueMd5: 0,
    afterFpDedup: 0,
    finalTracks: 0,
    featuredTracks: 0,
    rootTracks: 0,
  };

  console.log(
    chalk.bold(
      'Collection'.padEnd(18) +
      'Raw'.padStart(7) +
      'Music'.padStart(7) +
      'MD5'.padStart(7) +
      'FP'.padStart(7) +
      'Final'.padStart(7) +
      '  Feat / Root' +
      '  Unsynced'
    )
  );
  console.log(chalk.gray('-'.repeat(78)));

  for (const col of activeCollections) {
    const plan = scanCollection(col, options.source);
    plans.push(plan);
    const s = plan.stats;
    const featCount = s.finalTracks - s.rootCount;

    totals.rawMidis += s.rawMidis;
    totals.unsyncedRsls += s.unsyncedRsls;
    totals.passedMusicalGate += s.passedMusicalGate;
    totals.uniqueMd5 += s.uniqueMd5;
    totals.afterFpDedup += s.afterFpDedup;
    totals.finalTracks += s.finalTracks;
    totals.featuredTracks += featCount;
    totals.rootTracks += s.rootCount;

    console.log(
      chalk.white(s.target.padEnd(18)) +
      String(s.rawMidis).padStart(7) +
      String(s.passedMusicalGate).padStart(7) +
      String(s.uniqueMd5).padStart(7) +
      String(s.afterFpDedup).padStart(7) +
      chalk.green(String(s.finalTracks).padStart(7)) +
      `  ${String(featCount).padStart(4)} / ${String(s.rootCount).padEnd(4)}` +
      (s.unsyncedRsls > 0 ? chalk.yellow(String(s.unsyncedRsls).padStart(9)) : chalk.gray('        0'))
    );

    if (options.verbose) {
      if (col.featuredModels && col.featuredModels.length > 0) {
        for (const fm of col.featuredModels) {
          const cnt = s.featuredCounts[fm.folder] || 0;
          const color = cnt === 0 ? chalk.yellow : chalk.cyan;
          console.log(`    ${color('·')} ${fm.folder.padEnd(42)} ${color(String(cnt).padStart(4))} tracks`);
        }
        console.log(`    ${chalk.gray('·')} ${'(manufacturer root)'.padEnd(42)} ${chalk.gray(String(s.rootCount).padStart(4))} tracks`);
      }
      console.log(
        chalk.gray(
          `    rejected -> models:${s.skippedModel} sfxDir:${s.skippedSfxDir} tiny:${s.skippedTiny} nonMusical:${s.skippedNonMusical} parseErr:${s.skippedParseErr} genericOnly:${s.skippedGenericOnly}`
        )
      );
      if (s.sampleMerges.length > 0) {
        console.log(chalk.gray('    sample merges:'));
        for (const m of s.sampleMerges.slice(0, 5)) {
          console.log(
            chalk.gray(
              `      "${m.chosenTitle}" (${m.chosenModel}, ${m.variants} MIDIs / ${m.modelsCount} models) <- [${m.rawTitles.join(', ')}]`
            )
          );
        }
      }
    }
  }

  console.log(chalk.gray('-'.repeat(78)));
  console.log(
    chalk.bold('TOTAL'.padEnd(18)) +
    String(totals.rawMidis).padStart(7) +
    String(totals.passedMusicalGate).padStart(7) +
    String(totals.uniqueMd5).padStart(7) +
    String(totals.afterFpDedup).padStart(7) +
    chalk.green.bold(String(totals.finalTracks).padStart(7)) +
    `  ${String(totals.featuredTracks).padStart(4)} / ${String(totals.rootTracks).padEnd(4)}` +
    (totals.unsyncedRsls > 0 ? chalk.yellow(String(totals.unsyncedRsls).padStart(9)) : chalk.gray('        0'))
  );
  console.log('');

  if (options.report) {
    const reportObj = {
      generatedAt: new Date().toISOString(),
      source: options.source,
      target: options.target,
      totals,
      collections: plans.map((p) => ({
        target: p.collection.target,
        stats: p.stats,
        tracks: p.tracks.map((t) => ({
          path: t.relTargetPath,
          title: t.displayTitle,
          sourceModel: t.sourceModel,
          seenOnModelsCount: t.seenOnModelsCount,
          variantsCollapsed: t.variantsCollapsed,
          durationSec: t.durationSec,
          channels: t.channels,
          noteOns: t.noteOns,
        })),
      })),
    };
    fs.writeFileSync(options.report, JSON.stringify(reportObj, null, 2), 'utf8');
    console.log(chalk.cyan(`Wrote build report to ${options.report}`));
  }

  if (options.dryRun) {
    console.log(chalk.yellow('[dry-run] Plan calculated successfully. No files were written.'));
    return;
  }

  // Stage all selected collections
  const parentDir = path.dirname(options.target);
  fs.mkdirSync(parentDir, { recursive: true });
  const stagingDir = path.join(parentDir, `.ringtones-staging-${Date.now()}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  console.log(chalk.blue(`Staging ${totals.finalTracks} ringtones into ${stagingDir}...`));
  for (const plan of plans) {
    stageCollection(stagingDir, plan);
  }

  if (filterRe) {
    // Partial swap: only replace matched collection directories inside options.target
    fs.mkdirSync(options.target, { recursive: true });
    for (const plan of plans) {
      const stagedCol = path.join(stagingDir, plan.collection.target);
      const destCol = path.join(options.target, plan.collection.target);
      const backupCol = path.join(options.target, `.backup-${plan.collection.target}-${Date.now()}`);
      if (fs.existsSync(destCol)) fs.renameSync(destCol, backupCol);
      fs.renameSync(stagedCol, destCol);
      if (fs.existsSync(backupCol)) removeDirRecursive(backupCol);
    }
    removeDirRecursive(stagingDir);
  } else {
    // Full atomic swap
    const backupDir = path.join(parentDir, `.ringtones-old-${Date.now()}`);
    if (fs.existsSync(options.target)) {
      fs.renameSync(options.target, backupDir);
    }
    fs.renameSync(stagingDir, options.target);
    if (fs.existsSync(backupDir)) {
      removeDirRecursive(backupDir);
    }
  }

  console.log(chalk.green.bold(`✔ Imported ${totals.finalTracks} mobile ringtones across ${plans.length} collections.`));
  console.log(`Target catalog folder: ${chalk.bold(options.target)}`);
}

main();
