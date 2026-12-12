/**
 * Opt-In Configuration Table for Mobile Phone Ringtones Importer
 *
 * Edit this file to add/remove manufacturers, cherry-pick individual phone models
 * or reference packs, adjust featured model groupings, or pin/ban specific tracks,
 * then re-run:
 *
 *   npm run build:ringtones
 *   node scripts/build-ringtones.js --dry-run --verbose --filter Nokia
 */

const DEFAULT_SOURCE = '/Users/montag/Music/3.onj.me Phonetones (60k MIDI files, 210 MB)/unzipped';
const DEFAULT_TARGET = '/Users/montag/Music/Chip Archive/Mobile Ringtones';

/**
 * Global musical quality and path filtering thresholds.
 * Any collection entry in OPT_IN_COLLECTIONS may override these via a `filters` object.
 */
const GLOBAL_FILTERS = {
  // Fast pre-filter before SMF parsing (Nokia 1110 Nokia tune is 372 bytes)
  minSizeBytes: 300,
  // Keeps iconic short ringtones (Nokia Tune ~4.0s, Sony Ericsson ~4.6s) while rejecting short chimes
  minDurationSec: 3.5,
  maxDurationSec: 300,
  minNoteOns: 25,
  // Rejects long monotonous "beep beep" tones (e.g. 38s with 3 pitches)
  minUniquePitches: 8,

  // Subdirectories inside a phone model folder that contain non-ringtone SFX / alerts
  excludeDirRegex: /\b(system|ui|keypad|key\s*tones?|power|on[\s_-]*off|startup|shutdown|camera|shutter|sms|mms|msg|messages?|message\s*tones?|notifications?|alerts?|alarms?|calendar|ems|games?|game\s*tones?|beeps?|chimes?|discreet|voice|videos?|animations?|boot|charge|battery|connect|flip|slide|slider|folder|touch|dtmf|call\s*tones?|info\s*tones?|warning|error|sfx|effects?|sound\s*effects?)\b/i,

  // Filenames that indicate system/notification/alert tones rather than musical ringtones
  excludeFilenameRegex: /^(?:message|msg|sms|mms|alert|alarm|clock(?:[\s_-]*alert)?|calendar|reminder|notify|notifier|notification|startup|shutdown|power[\s_-]*(?:on|off)|wakeup(?:[\s_-]*tone)?|phone[\s_-]*startup|kvm[\s_-]*start|cmidi[\s_-]*mail|keypad|key[\s_-]*tone|camera|shutter|charging|battery|low[\s_-]*battery|call[\s_-]*(?:connect|connected|end|ended)|error|warning|confirm|click|tick|dtmf|beep|vibrate|vibra)(?:[\s_-]*\d+|_.*)?$/i,

  // Model folder suffixes representing regional/carrier-branded firmware variants or prototypes
  excludeRegionalCarrierModelRegex: /-(?:India|China|Middle-East|Southeast-Asia|Indonesia|Russia|Brazil|Latin|Telcel|Movistar|Bouygues|Orange|Vodafone|T-Mobile|ATT|Cingular|Verizon|Sprint|Virgin|Claro|TIM|Swisscom|O2|Three|EE|SoftBank|Docomo|au|SKT|KT|LGU|China-Mobile|Unicom|Telecom|Personal|Plus-PL|Etisalat|Smartfren|Tata|Ceria|Esia|Telus|Bell-Mobility|AIS|Prototype)\b/i,
};

/**
 * Curated Opt-In Collections.
 *
 * Each entry produces one top-level folder under Mobile Ringtones/ with strictly
 * per-manufacturer 3-stage fuzzy deduplication (MD5 -> Melodic Fingerprint -> Title).
 *
 * Fields:
 *   target:                Output folder name under Mobile Ringtones/
 *   sources:               Array of relative folder paths under 3.onj.me/unzipped
 *   includeSpecial:        Optional allowlist of "! ..." folders to scan under a maker
 *   excludeRegionalModels: Boolean (default true); set false to keep regional/carrier dumps
 *   includeModels:         Optional array of RegExp/strings to allowlist specific models only
 *   excludeModels:         Optional array of RegExp/strings to exclude additional models
 *   featuredModels:        Optional ordered (chronological) array of { folder, match: [...] }.
 *                          Deduplicated songs matching a featured model are placed into their
 *                          earliest matching subfolder; all remaining songs go in the maker root.
 *   filters:               Optional overrides for GLOBAL_FILTERS
 */
const OPT_IN_COLLECTIONS = [
  {
    target: 'Nokia',
    sources: ['Nokia'],
    includeSpecial: ['! Downloadable', '! Series 30 MIDI simulator ringtones'],
    // Ordered chronologically so shared ringtones land in their first iconic appearance
    featuredModels: [
      { folder: '3510 Series (3510, 3510i, 3560, 3585)', match: [/^3510/i, /^3530/i, /^3560/i, /^3585/i, /^3586/i] },
      { folder: '7650, 3650', match: [/^7650/i, /^3650/i, /^3660/i] },
      { folder: 'N-Gage', match: [/^N-Gage/i] },
      { folder: '6600 Series (6600, 6630, 6680)', match: [/^6600/i, /^6630/i, /^6670/i, /^6680/i] },
      { folder: '6230 Series (6230, 6230i)', match: [/^6230/i, /^6235/i, /^6225/i] },
      { folder: '3220, 3250', match: [/^3220/i, /^3250/i] },
      { folder: '1110, 1200 Series', match: [/^1110/i, /^1112/i, /^1200/i, /^1202/i, /^1208/i, /^1209/i] },
      { folder: 'N-Series', match: [/^N\d+/i] },
    ],
  },
  {
    target: 'Motorola',
    sources: ['Motorola'],
    includeSpecial: ['! Unassorted ringtones', '! Downloadable ringtones'],
    featuredModels: [
      { folder: 'C350', match: [/^C350/i, /^C332/i] },
      { folder: 'V-Series (V300, V525, V600)', match: [/^V300/i, /^V525/i, /^V600/i] },
      { folder: 'E680', match: [/^E680/i] },
      { folder: 'RAZR V3', match: [/^RAZR-V3/i] },
      { folder: 'ROKR (E1, E2)', match: [/^ROKR-E1/i, /^ROKR-E2/i] },
      { folder: 'SLVR, PEBL, KRZR', match: [/^SLVR-L7/i, /^PEBL-U6/i, /^KRZR-K1/i] },
      { folder: 'RAZR2 (V8, V9)', match: [/^RAZR2-V8/i, /^RAZR2-V9/i] },
    ],
  },
  {
    target: 'Samsung',
    sources: ['Samsung'],
    includeSpecial: ['! PC Studio 2.0', '! PC Studio 3.0'],
    featuredModels: [
      { folder: 'A-Series (SCH-A650, SPH-A660)', match: [/^SCH-A650/i, /^SPH-A660/i] },
      { folder: 'D-Series (SGH-D600, SGH-D900)', match: [/^SGH-D600/i, /^SGH-D900/i] },
      { folder: 'SGH-P850, SGH-T809', match: [/^SGH-P850/i, /^SGH-T809/i] },
      { folder: 'SGH-C450', match: [/^SGH-C450/i] },
      { folder: 'E-Series (SGH-E250, GT-E1080, GT-E1200)', match: [/^SGH-E250/i, /^GT-E1080/i, /^GT-E12\d\d/i] },
    ],
  },
  {
    target: 'LG',
    sources: ['LG'],
    includeSpecial: ['!-Contents-Banks-DXMs'],
    featuredModels: [
      { folder: 'G7100, U8110', match: [/^G7100/i, /^U8110/i] },
      { folder: 'VX-Series (VX6000, VX8100, VX8300, VX9800)', match: [/^VX6000/i, /^VX8100/i, /^VX8300/i, /^VX9800/i] },
      { folder: 'Chocolate', match: [/Chocolate/i] },
      { folder: 'Shine', match: [/Shine/i] },
    ],
  },
  {
    target: 'Sony Ericsson',
    sources: ['Sony Ericsson', 'Sony'],
    includeSpecial: ['! Downloadable ringtones', '! MMS Home Studio 1.1'],
    featuredModels: [
      { folder: 'T-Series (T300, T610, Z600)', match: [/^T300/i, /^T610/i, /^Z600/i] },
      { folder: 'P-Series (P800, P900)', match: [/^P800/i, /^P900/i] },
      { folder: 'K-Series (K500i, K700i, K750i, K800i)', match: [/^K500i/i, /^K700i/i, /^K750i/i, /^K800i/i] },
      { folder: 'Walkman (W-Series)', match: [/^W\d+/i] },
    ],
  },
  {
    target: 'Siemens',
    sources: ['Siemens', 'BenQ-Siemens'],
    featuredModels: [
      { folder: 'SL45', match: [/^SL45/i] },
      { folder: '55-Series (C55, M55, S55)', match: [/^[CMS]55/i, /^MC60/i] },
      { folder: 'Xelibri', match: [/^Xelibri/i] },
      { folder: '65-Series (C65, CX65, S65, SK65)', match: [/^(C|CX|M|S|SK)65/i] },
      { folder: '75-Series (C75, CX75, SL75)', match: [/^(C|CX|SL)75/i] },
    ],
  },
  { target: 'Alcatel', sources: ['Alcatel'], includeSpecial: ['! PC-Suite-4.17'] },
  { target: 'Sanyo', sources: ['Sanyo'] },
  { target: 'Philips', sources: ['Philips'] },
  { target: 'Panasonic', sources: ['Panasonic'] },
  { target: 'Kyocera', sources: ['Kyocera'], includeSpecial: ['! Downloadable'] },
  { target: 'BlackBerry', sources: ['BlackBerry'] },
  { target: 'Palm', sources: ['Palm'] },
  { target: 'Danger', sources: ['Danger'] },
  { target: 'Huawei', sources: ['Huawei'] },
  { target: 'ZTE', sources: ['ZTE'] },
  { target: 'Audiovox', sources: ['Audiovox'] },
  { target: 'Pantech', sources: ['Pantech'] },

  // Special / Reference packs using the "- " convention
  {
    target: '- Misc -',
    sources: [
      '! Misc/Beatnik soundbank demos',
      '! Misc/miniBAE source code audio',
      '! Misc/MediaTek source code audio',
      '! Misc/Mobileer demo ringtones',
      '! Misc/MOSSTones',
      '! Misc/Common Spreadtrum ringtones',
      '! Misc/Spreadtrum source code audio',
    ],
    featuredModels: [
      { folder: 'Beatnik (miniBAE)', match: [/^Beatnik/i, /^miniBAE/i] },
      { folder: 'MediaTek', match: [/^MediaTek/i] },
      { folder: 'Mobileer', match: [/^Mobileer/i] },
      { folder: 'Spreadtrum', match: [/Spreadtrum/i] },
      { folder: 'MOSSTones', match: [/^MOSSTones/i] },
    ],
  },
];

/**
 * Explicit individual file opt-ins (bypassing filters).
 * Example:
 *   { sourceRelPath: 'Nokia/3510/Cicada.mid', target: 'Nokia', subfolder: '3510 Series (3510, 3510i, 3560, 3585)', title: 'Cicada' }
 */
const FORCE_INCLUDE = [];

/**
 * Explicit exclusions by regex (matched against relative source path) or { target, title } rule.
 * Example:
 *   { target: 'LG', title: /^ring\s*\d+$/i }
 */
const FORCE_EXCLUDE = [];

module.exports = {
  DEFAULT_SOURCE,
  DEFAULT_TARGET,
  GLOBAL_FILTERS,
  OPT_IN_COLLECTIONS,
  FORCE_INCLUDE,
  FORCE_EXCLUDE,
};
