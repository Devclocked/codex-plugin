/**
 * First-prompt thread titles for Codex hooks (DEV-1260).
 *
 * A thread Codex never named — `codex exec`, an SDK run — has no `Thread.name`
 * in `state_*.sqlite` and no shell title. Its one human-written name is the
 * first user prompt in its rollout file, which this module reads.
 *
 * Consent: raw prompt text is a stricter contract than the shell titles beside
 * it. Shell titles are deliberate names and ship by default; a prompt is the
 * user's own words, so `promptTitlesEnabled()` requires an explicit opt-in and
 * defaults to OFF.
 *
 * The skip rules below are a hand copy. The source of truth is
 * `packages/daemon/src/parsers/codexFirstPrompt.ts` — change both together.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_PROMPT_TITLE_LEN = 60;
/** Bound on the head of a rollout file: the first user message is line ~3. */
const MAX_ROLLOUT_LINES = 40;
/**
 * A single record can be tens of megabytes — a pasted transcript, an inlined
 * image. Such a line is never a prompt, so it is skipped whole and costs
 * nothing against the budget below; charging it would end the read before the
 * prompt, which is what a flat 512 KB head cap did to 45% of real rollouts.
 */
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_ROLLOUT_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
/** Newest-first search depth under sessions/YYYY/MM/DD. */
const MAX_DAY_DIRS = 7;

/**
 * The wrapper shapes Codex injects ahead of the user's own words, plus the
 * approval-assessor preamble, which is Codex talking to itself and accounted
 * for 17 of 56 titles on a real machine before it was skipped.
 */
const WRAPPER_PART_MARKERS = {
  startsWith: [
    '<',
    '# AGENTS.md',
    'AGENTS.md instructions',
    'The following is the Codex agent history',
  ],
  includes: ['<INSTRUCTIONS>'],
};

function safeHomedir() {
  try {
    const home = os.homedir();
    return typeof home === 'string' ? home : '';
  } catch {
    return '';
  }
}

function daemonConfigPath(home = safeHomedir()) {
  return home ? path.join(home, '.config', 'devclocked', 'daemon-config.json') : '';
}

/**
 * Whether prompt-derived titles may leave this host. Unlike shell titles this
 * defaults to OFF, and either side saying no is enough to keep it off: an
 * explicit `track_session_titles: false` in the desktop's daemon-config.json
 * (the same setting the daemon honours, DEV-854) is the user's own answer on
 * this machine and outranks `DEVCLOCKED_TRACK_SESSION_TITLES=1`, while `=0`
 * remains the host-wide kill switch and outranks a config `true`.
 */
function promptTitlesEnabled(env = process.env, configPath = daemonConfigPath()) {
  const fromEnv = typeof env.DEVCLOCKED_TRACK_SESSION_TITLES === 'string'
    ? env.DEVCLOCKED_TRACK_SESSION_TITLES.trim().toLowerCase()
    : '';
  const envOn = fromEnv === '1' || fromEnv === 'true';
  const envOff = fromEnv === '0' || fromEnv === 'false';

  let configOn = false;
  let configOff = false;
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (config && typeof config === 'object') {
      const setting = config.track_session_titles ?? config.trackSessionTitles;
      configOn = setting === true;
      configOff = setting === false;
    }
  } catch {
    // No desktop config on this host — neither on nor off, so the default holds.
  }

  if (envOff || configOff) return false;
  return envOn || configOn;
}

// Cut by code point, not by UTF-16 code unit. Slicing an emoji in half leaves a
// lone surrogate, and PostgREST rejects the whole activity_logs batch with
// PGRST102 rather than just the offending title (DEV-1260).
function truncateLabel(value, max = MAX_PROMPT_TITLE_LEN) {
  const clean = String(value).replace(/\s+/g, ' ').trim();
  const points = Array.from(clean);
  if (points.length <= max) return clean;
  const cut = points.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const head = lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${head.join('').trimEnd()}…`;
}

function isWrapperPart(text) {
  const trimmed = String(text).trim();
  if (WRAPPER_PART_MARKERS.startsWith.some((marker) => trimmed.startsWith(marker))) return true;
  return WRAPPER_PART_MARKERS.includes.some((marker) => trimmed.includes(marker));
}

/** Title from one rollout line, or null if it is not a user prompt. */
function firstPromptTitle(rawLine) {
  if (!rawLine || typeof rawLine !== 'object') return null;
  if (rawLine.type !== 'response_item') return null;

  const payload = rawLine.payload;
  if (!payload || typeof payload !== 'object') return null;
  if (payload.role !== 'user') return null;
  if (!Array.isArray(payload.content)) return null;

  for (const part of payload.content) {
    if (!part || typeof part !== 'object') continue;
    const text = part.text;
    if (typeof text !== 'string' || !text.trim()) continue;
    if (isWrapperPart(text)) continue;

    const firstLine = text.split('\n').map((line) => line.trim()).find(Boolean);
    if (!firstLine) continue;
    return truncateLabel(firstLine);
  }

  return null;
}

function codexHome(env = process.env, home = safeHomedir()) {
  const configured = typeof env.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  return configured || (home ? path.join(home, '.codex') : '');
}

function descendingDirs(parent) {
  try {
    return fs.readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/**
 * Rollout file for a thread id, searched newest-first through
 * `sessions/YYYY/MM/DD`. A hook fires while its thread is live, so the file is
 * almost always in the first day directory; the depth cap stops a host with
 * years of sessions paying for a full walk on every miss.
 */
function rolloutPathForThread(threadId, root = codexHome()) {
  if (!root) return null;
  const sessions = path.join(root, 'sessions');
  const suffix = `-${threadId}.jsonl`;
  let dayDirs = 0;

  for (const year of descendingDirs(sessions)) {
    for (const month of descendingDirs(path.join(sessions, year))) {
      for (const day of descendingDirs(path.join(sessions, year, month))) {
        if (dayDirs >= MAX_DAY_DIRS) return null;
        dayDirs += 1;

        const dir = path.join(sessions, year, month, day);
        let names;
        try {
          names = fs.readdirSync(dir);
        } catch {
          continue;
        }
        const hit = names.find((name) => name.endsWith(suffix));
        if (hit) return path.join(dir, hit);
      }
    }
  }
  return null;
}

/**
 * Up to MAX_ROLLOUT_LINES complete lines from the head of a rollout file,
 * skipping any line over MAX_LINE_BYTES without charging it to the budget.
 */
function readRolloutHead(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const lines = [];
    let segments = [];
    let pendingBytes = 0;
    let pendingOversized = false;
    let countedBytes = 0;
    let position = 0;

    while (lines.length < MAX_ROLLOUT_LINES && countedBytes < MAX_ROLLOUT_BYTES) {
      const bytesRead = fs.readSync(fd, chunk, 0, READ_CHUNK_BYTES, position);
      if (bytesRead <= 0) break;
      position += bytesRead;

      let start = 0;
      while (start < bytesRead) {
        // indexOf scans the whole allocation, so bytes past this read are stale.
        const found = chunk.indexOf(0x0a, start);
        const end = found === -1 || found >= bytesRead ? bytesRead : found;

        if (!pendingOversized) {
          pendingBytes += end - start;
          if (pendingBytes > MAX_LINE_BYTES) {
            pendingOversized = true;
            segments = [];
          } else {
            segments.push(Buffer.from(chunk.subarray(start, end)));
          }
        }

        if (end === bytesRead) break;

        if (!pendingOversized) {
          lines.push(Buffer.concat(segments).toString('utf8'));
          countedBytes += pendingBytes + 1;
        }
        segments = [];
        pendingBytes = 0;
        pendingOversized = false;
        start = end + 1;
        if (lines.length >= MAX_ROLLOUT_LINES) break;
      }
    }

    return lines;
  } catch {
    return [];
  } finally {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch {
      // A close failure cannot improve this hook event.
    }
  }
}

/** `{ title, source }` for a Codex thread id, or null. */
function lookupThreadPrompt(threadId, root = codexHome()) {
  if (typeof threadId !== 'string' || !threadId.trim()) return null;

  const filePath = rolloutPathForThread(threadId.trim(), root);
  if (!filePath) return null;

  for (const line of readRolloutHead(filePath)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const title = firstPromptTitle(record);
    if (title) return { title, source: 'first_prompt' };
  }

  return null;
}

module.exports = {
  MAX_LINE_BYTES,
  MAX_PROMPT_TITLE_LEN,
  MAX_ROLLOUT_BYTES,
  MAX_ROLLOUT_LINES,
  WRAPPER_PART_MARKERS,
  codexHome,
  firstPromptTitle,
  isWrapperPart,
  lookupThreadPrompt,
  promptTitlesEnabled,
  readRolloutHead,
  rolloutPathForThread,
  truncateLabel,
};
