const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TRACK_PATH = path.join(__dirname, 'track.js');

function runTrack(stdinJson, home) {
  return spawnSync(process.execPath, [TRACK_PATH], {
    input: stdinJson,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH, HOME: home },
    timeout: 15_000,
  });
}

function queueDir(home) {
  return path.join(home, '.config', 'devclocked', 'codex-plugin-queue');
}

function readQueue(home) {
  const dir = queueDir(home);
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf-8'));
}

test('track.js marks Demuxx agent-sent prompts and drops their text (DEV-1424)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'devclocked-codex-track-test-'));
  const prompts = {
    tagged: '[demuxx:auto v1 kind=thread]\nsecret agent body',
    mention: 'please look at [demuxx:auto v1 kind=thread] secret human body',
    typed: 'secret typed body',
  };
  for (const [threadId, prompt] of Object.entries(prompts)) {
    const result = runTrack(JSON.stringify({ hook_event_name: 'UserPromptSubmit', thread_id: threadId, turn_id: 't1', prompt }), home);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '{}');
  }

  const raw = readQueue(home);
  assert.equal(raw.length, 3);
  const byThread = Object.fromEntries(raw.map((text) => JSON.parse(text).input).map((input) => [input.thread_id, input]));
  assert.equal(byThread.tagged.devclocked_capture.synthetic_prompt, true);
  assert.equal(byThread.mention.devclocked_capture.synthetic_prompt, false);
  assert.equal(byThread.typed.devclocked_capture.synthetic_prompt, false);
  for (const input of Object.values(byThread)) assert.equal(Object.hasOwn(input, 'prompt'), false);
  const joined = raw.join('\n');
  assert.equal(joined.includes('secret'), false);
  assert.equal(joined.includes('demuxx'), false);
});

test('track.js keeps existing capture keys when it stamps synthetic_prompt (DEV-1424)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'devclocked-codex-track-test-'));
  const result = runTrack(
    JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      thread_id: 'thread-merge',
      prompt: '[demuxx:auto v1 kind=schedule]\nbody',
      devclocked_capture: { remote: true },
    }),
    home
  );
  assert.equal(result.status, 0, result.stderr);
  const [input] = readQueue(home).map((text) => JSON.parse(text).input);
  assert.deepEqual(input.devclocked_capture, { remote: true, synthetic_prompt: true });
});
