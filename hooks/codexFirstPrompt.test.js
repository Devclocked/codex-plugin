const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  firstPromptTitle,
  isWrapperPart,
  lookupThreadPrompt,
  promptTitlesEnabled,
  rolloutPathForThread,
} = require('./codexFirstPrompt');

// All prompt text below is synthetic.
const THREAD_ID = '0193c0de-0000-4000-8000-abcdef000001';
const WRAP_PLUGINS = '<recommended_plugins>\nexample-plugin: a synthetic entry.\n</recommended_plugins>';
const WRAP_AGENTS = '# AGENTS.md instructions for /tmp/fixture-repo\n\n<INSTRUCTIONS>\nSynthetic.\n</INSTRUCTIONS>';
const WRAP_ENV = '<environment_context>\n  <cwd>/tmp/fixture-repo</cwd>\n</environment_context>';
const HARNESS_PREAMBLE = 'The following is the Codex agent history whose request you are assessing.\nSynthetic.';

function userLine(...texts) {
  return {
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: texts.map((text) => ({ type: 'input_text', text })) },
  };
}

function stageCodexHome(lines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devclocked-codex-first-prompt-'));
  const dir = path.join(root, 'sessions', '2026', '03', '04');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `rollout-2026-03-04T09-00-00-${THREAD_ID}.jsonl`),
    lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
  );
  return root;
}

test('promptTitlesEnabled defaults to off and needs a literal true', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devclocked-prompt-gate-'));
  const configPath = path.join(dir, 'daemon-config.json');
  const missing = path.join(dir, 'missing.json');

  assert.equal(promptTitlesEnabled({}, missing), false);

  // The shell gate treats "no config" and "not false" as on. This one does not.
  fs.writeFileSync(configPath, JSON.stringify({ apiKey: 'x' }));
  assert.equal(promptTitlesEnabled({}, configPath), false);

  fs.writeFileSync(configPath, JSON.stringify({ track_session_titles: 'true' }));
  assert.equal(promptTitlesEnabled({}, configPath), false);

  fs.writeFileSync(configPath, JSON.stringify({ track_session_titles: true }));
  assert.equal(promptTitlesEnabled({}, configPath), true);

  fs.writeFileSync(configPath, JSON.stringify({ trackSessionTitles: true }));
  assert.equal(promptTitlesEnabled({}, configPath), true);

  assert.equal(promptTitlesEnabled({ DEVCLOCKED_TRACK_SESSION_TITLES: '1' }, missing), true);
  assert.equal(promptTitlesEnabled({ DEVCLOCKED_TRACK_SESSION_TITLES: 'TRUE' }, missing), true);
  assert.equal(promptTitlesEnabled({ DEVCLOCKED_TRACK_SESSION_TITLES: '0' }, missing), false);
  assert.equal(promptTitlesEnabled({ DEVCLOCKED_TRACK_SESSION_TITLES: 'False' }, missing), false);
});

test('either side saying no keeps prompt titles off', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devclocked-prompt-matrix-'));
  const onPath = path.join(dir, 'on.json');
  const offPath = path.join(dir, 'off.json');
  fs.writeFileSync(onPath, JSON.stringify({ track_session_titles: true }));
  fs.writeFileSync(offPath, JSON.stringify({ track_session_titles: false }));

  const on = { DEVCLOCKED_TRACK_SESSION_TITLES: '1' };
  const off = { DEVCLOCKED_TRACK_SESSION_TITLES: '0' };

  // env on  x config on   -> on
  assert.equal(promptTitlesEnabled(on, onPath), true);
  // env on  x config off  -> off, the machine's own answer wins
  assert.equal(promptTitlesEnabled(on, offPath), false);
  // env off x config on   -> off, the host kill switch wins
  assert.equal(promptTitlesEnabled(off, onPath), false);
  // env off x config off  -> off
  assert.equal(promptTitlesEnabled(off, offPath), false);
});

test('wrapper parts are skipped whole, never stripped', () => {
  assert.equal(isWrapperPart(WRAP_PLUGINS), true);
  assert.equal(isWrapperPart(WRAP_AGENTS), true);
  assert.equal(isWrapperPart(WRAP_ENV), true);
  assert.equal(isWrapperPart('Rename the billing cron job'), false);
});

test('the Codex approval-assessor preamble is not a title', () => {
  assert.equal(isWrapperPart(HARNESS_PREAMBLE), true);
  assert.equal(isWrapperPart('AGENTS.md instructions for /tmp/repo\n\nBe brief.'), true);
  assert.equal(firstPromptTitle(userLine(WRAP_PLUGINS, HARNESS_PREAMBLE)), null);
});

test('truncation never cuts an emoji in half (PGRST102 on activity_logs)', () => {
  const title = firstPromptTitle(userLine('\u{1F600}'.repeat(40)));
  assert.ok(title);
  assert.ok(Array.from(title).length <= 60, `title was ${Array.from(title).length} code points`);
  assert.doesNotThrow(() => JSON.stringify(title));
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(title),
    false,
    'truncation left an unpaired surrogate',
  );
});

test('firstPromptTitle takes the first surviving part, capped at 60 chars', () => {
  assert.equal(
    firstPromptTitle(userLine(WRAP_PLUGINS, WRAP_AGENTS, WRAP_ENV, 'Rename the billing cron job\nThen redeploy.')),
    'Rename the billing cron job',
  );
  assert.equal(firstPromptTitle(userLine(WRAP_PLUGINS, WRAP_AGENTS, WRAP_ENV)), null);
  assert.equal(firstPromptTitle({ type: 'turn_context', payload: { cwd: '/tmp' } }), null);

  const long = firstPromptTitle(userLine('Rename the billing cron job and reconcile every invoice line item'));
  assert.ok(long.length <= 60);
  assert.ok(long.endsWith('…'));
});

test('lookupThreadPrompt reads the thread rollout and names its source', () => {
  const root = stageCodexHome([
    { type: 'session_meta', payload: { id: THREAD_ID } },
    userLine(WRAP_PLUGINS, WRAP_AGENTS, WRAP_ENV),
    userLine('Rename the billing cron job'),
  ]);
  try {
    assert.ok(rolloutPathForThread(THREAD_ID, root));
    assert.deepEqual(lookupThreadPrompt(THREAD_ID, root), {
      title: 'Rename the billing cron job',
      source: 'first_prompt',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a multi-megabyte record is skipped without ending the read', () => {
  // Real rollouts put pasted transcripts and inlined images on early lines: a
  // flat byte cap stopped before the prompt on 45% of this machine's files.
  const root = stageCodexHome([
    { type: 'session_meta', payload: { id: THREAD_ID } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(3 * 1024 * 1024) }] } },
    userLine(WRAP_PLUGINS, WRAP_AGENTS, WRAP_ENV),
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'y'.repeat(3 * 1024 * 1024) }] } },
    userLine('Rename the billing cron job'),
  ]);
  try {
    assert.deepEqual(lookupThreadPrompt(THREAD_ID, root), {
      title: 'Rename the billing cron job',
      source: 'first_prompt',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the line cap still bounds the read', () => {
  // 40 small non-prompt lines ahead of the prompt: the prompt is out of budget.
  const filler = Array.from({ length: 45 }, () => ({ type: 'event_msg', payload: { type: 'token_count' } }));
  const root = stageCodexHome([
    { type: 'session_meta', payload: { id: THREAD_ID } },
    ...filler,
    userLine('Rename the billing cron job'),
  ]);
  try {
    assert.equal(lookupThreadPrompt(THREAD_ID, root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lookupThreadPrompt returns null when every part is a wrapper', () => {
  const root = stageCodexHome([
    { type: 'session_meta', payload: { id: THREAD_ID } },
    userLine(WRAP_PLUGINS, WRAP_AGENTS, WRAP_ENV),
  ]);
  try {
    assert.equal(lookupThreadPrompt(THREAD_ID, root), null);
    assert.equal(lookupThreadPrompt('thread-with-no-rollout', root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
