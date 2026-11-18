import ReactGA from 'react-ga4';
import debounce from 'lodash/debounce.js';
import { onINP } from 'web-vitals/attribution';

const GA_ID = process.env.REACT_APP_GOOGLE_ANALYTICS_ID;
const ROUTE_GROUPS = ['/browse', '/favorites', '/local', '/top'];
let webVitalsInitialized = false;

function getRouteGroup(pathname = '') {
  if (pathname === '/' || pathname === '') return 'search';
  const match = ROUTE_GROUPS.find(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`));
  return match ? match.slice(1) : 'other';
}

function sanitizeScriptUrl(rawUrl) {
  if (!rawUrl) return '';
  const withoutQuery = String(rawUrl).split(/[?#]/)[0];
  if (typeof window !== 'undefined' && withoutQuery.startsWith(window.location.origin)) {
    return withoutQuery.slice(window.location.origin.length).slice(0, 100);
  }
  return withoutQuery.replace(/^https?:\/\//, '').slice(0, 100);
}

function isBot() {
  if (typeof navigator === 'undefined') return true;
  if (navigator.webdriver) return true;
  const botRegex = /bot|crawler|spider|crawling|slurp|duckduckbot|baiduspider|yandex|bingbot|googlebot/i;
  return botRegex.test(navigator.userAgent || '');
}

function reportINP(metric) {
  const { attribution = {} } = metric;
  const longestScript = attribution.longestScript;
  const scriptEntry = longestScript?.entry;

  const rawTarget = attribution.interactionTarget || '';
  const interactionTarget = rawTarget.length > 100 ? rawTarget.slice(-100) : rawTarget;

  const params = {
    value: Math.round(metric.value),
    metric_id: metric.id,
    metric_rating: metric.rating,
    navigation_type: metric.navigationType || 'unknown',
    route_group: getRouteGroup(typeof window !== 'undefined' ? window.location.pathname : ''),
    interaction_type: attribution.interactionType || 'unknown',
    interaction_target: interactionTarget,
    load_state: attribution.loadState || 'unknown',
    inp_input_delay: Math.round(attribution.inputDelay || 0),
    inp_processing_ms: Math.round(attribution.processingDuration || 0),
    inp_presentation_ms: Math.round(attribution.presentationDelay || 0),
  };

  if (attribution.totalScriptDuration != null) {
    params.script_total_ms = Math.round(attribution.totalScriptDuration);
  }
  if (attribution.totalStyleAndLayoutDuration != null) {
    params.style_layout_ms = Math.round(attribution.totalStyleAndLayoutDuration);
  }
  if (longestScript) {
    params.longest_script_subpart = longestScript.subpart || '';
    params.longest_script_ms = Math.round(longestScript.intersectingDuration || 0);
    if (scriptEntry?.sourceURL) {
      params.longest_script_url = sanitizeScriptUrl(scriptEntry.sourceURL);
    }
    if (scriptEntry?.invoker) {
      params.longest_script_invoker = String(scriptEntry.invoker).slice(0, 100);
    }
  }

  logEvent('INP', params);
}

export function initGA() {
  if (!GA_ID) {
    return;
  }

  if (isBot()) {
    return;
  }

  ReactGA.initialize(GA_ID, {
    testMode: process.env.NODE_ENV !== 'production',
  });

  if (!webVitalsInitialized) {
    webVitalsInitialized = true;
    onINP(reportINP);
  }
}

export function logEvent(name, params = {}) {
  if (isBot()) return;
  if (process.env.NODE_ENV !== 'production') {
    console.debug('[GA4]', name, params);
  }
  ReactGA.event(name, params);
}

export function logPlaySong({
  songId,
  songPath,
  title,
  artist,
  game,
  system,
  subtune = 0,
  durationMs,
  playbackSource = 'catalog',
} = {}) {
  const parts = (songPath || '').split('/');
  const derivedSystem = system || (parts.length > 1 ? parts[0] : undefined);
  const fileName = parts.pop() || '';

  const params = {
    song_title: title || fileName || '(unknown)',
    playback_source: playbackSource,
  };

  if (songId != null) params.song_id = String(songId);
  if (songPath) params.song_path = songPath;
  if (artist) params.artist = artist;
  if (game) params.game = game;
  if (derivedSystem) params.system = derivedSystem;
  if (subtune != null) params.subtune = Number(subtune);
  if (durationMs != null && durationMs > 0) {
    params.duration_seconds = Math.round(durationMs / 1000);
  }

  logEvent('play_song', params);
}

let lastLoggedSearch = null;

export const debouncedLogSearch = debounce((query, resultsCount) => {
  const trimmed = (query || '').trim();
  if (!trimmed || trimmed.toLowerCase() === lastLoggedSearch?.toLowerCase()) {
    return;
  }
  lastLoggedSearch = trimmed;

  const params = {
    search_term: trimmed,
  };
  if (resultsCount != null) {
    params.results_count = Number(resultsCount);
  }

  logEvent('search', params);
}, 800);

export function resetSearchHistory() {
  lastLoggedSearch = null;
  debouncedLogSearch.cancel();
}

export function logAddFavorite({
  songId,
  path,
  title,
  artist,
  system,
} = {}) {
  const parts = (path || '').split('/');
  const derivedSystem = system || (parts.length > 1 ? parts[0] : undefined);
  const fileName = parts.pop() || '';

  const params = {
    item_id: songId != null ? String(songId) : path,
    item_name: title || fileName || '(unknown)',
  };

  if (songId != null) params.song_id = String(songId);
  if (path) params.song_path = path;
  if (artist) params.artist = artist;
  if (derivedSystem) params.system = derivedSystem;

  logEvent('add_favorite', params);
}

export default ReactGA;
