const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Stream/state helpers below touch disk under $HOME/.config/devclocked. Point
// HOME at a throwaway dir before requiring runtime.js so tests never read or
// write the real plugin state.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'devclocked-codex-runtime-test-'));

const {
  buildTrackTickRequest,
  classifyActivity,
  isTrackTickProcessed,
  resolveStream,
  saveStreamState,
} = require('./runtime');

test('resolveStream keeps root thread id stable for Codex hooks', () => {
  const stream = resolveStream('PostToolUse', {
    thread_id: 'thread-123',
    turn_id: 'turn-456',
    tool_name: 'Bash',
  });

  assert.equal(stream.rootStreamId, 'thread-123');
  assert.equal(stream.streamId, 'turn-456');
  assert.equal(stream.throttleId, 'thread-123');
});

test('buildTrackTickRequest emits codex-compatible ai_tool metadata', () => {
  const payload = buildTrackTickRequest(
    'UserPromptSubmit',
    {
      thread_id: 'thread-123',
      turn_id: 'turn-456',
      cwd: '/tmp/example',
      timestamp: '2026-04-18T10:00:00.000Z',
    },
    {
      streamId: 'turn-456',
      parentStreamId: null,
      rootStreamId: 'thread-123',
      isSubagent: false,
      gitBranch: null,
    },
    { branch: 'main', repo_name: 'example' },
    { repoUrl: null, repoFullName: null, workspaceFingerprint: null }
  );

  const aiTool = payload.ticks[0].activity_context.ai_tool;
  assert.equal(aiTool.tool, 'codex-cli');
  assert.equal(aiTool.stream_id, 'turn-456');
  assert.equal(aiTool.root_stream_id, 'thread-123');
  assert.equal(aiTool.session_file_id, 'thread-123');
});

test('Stop reuses the last real activity type recorded for the stream', () => {
  const stream = { streamId: 'turn-9', rootStreamId: 'thread-stop-1', throttleId: 'thread-stop-1' };
  saveStreamState('thread-stop-1', { last_tick_at: Date.now() - 60_000, last_activity_type: 'planning' });

  const activity = classifyActivity('Stop', {}, stream);
  assert.equal(activity.activity_type, 'planning');
  assert.equal(activity.sub_type, 'session_end');
});

test('Stop omits activity_type when the stream has no recorded activity', () => {
  const stream = { streamId: 'turn-9', rootStreamId: 'thread-stop-2', throttleId: 'thread-stop-2' };

  const activity = classifyActivity('Stop', {}, stream);
  assert.equal(activity.activity_type, undefined);
  assert.equal(activity.sub_type, 'session_end');
});

test('Stop runtime_ms reflects elapsed time since the last tick when known', () => {
  const stream = { streamId: 'turn-9', rootStreamId: 'thread-stop-3', throttleId: 'thread-stop-3' };
  saveStreamState('thread-stop-3', { last_tick_at: Date.now() - 42_000, last_activity_type: 'coding' });

  const payload = buildTrackTickRequest(
    'Stop',
    { thread_id: 'thread-stop-3', timestamp: new Date().toISOString() },
    stream,
    { branch: null, repo_name: 'example' },
    { repoUrl: null, repoFullName: null, workspaceFingerprint: null }
  );

  const aiTool = payload.ticks[0].activity_context.ai_tool;
  assert.ok(aiTool.runtime_ms >= 42_000, `expected elapsed runtime, got ${aiTool.runtime_ms}`);
});

test('Stop runtime_ms falls back to the fixed estimate with no prior tick', () => {
  const stream = { streamId: 'turn-9', rootStreamId: 'thread-stop-4', throttleId: 'thread-stop-4' };

  const payload = buildTrackTickRequest(
    'Stop',
    { thread_id: 'thread-stop-4', timestamp: new Date().toISOString() },
    stream,
    { branch: null, repo_name: 'example' },
    { repoUrl: null, repoFullName: null, workspaceFingerprint: null }
  );

  assert.equal(payload.ticks[0].activity_context.ai_tool.runtime_ms, 5_000);
});

test('isTrackTickProcessed rejects accepted but unprocessed responses', () => {
  assert.equal(isTrackTickProcessed({
    status: 200,
    body: JSON.stringify({ processed_count: 0, session_updated: false }),
  }), false);
  assert.equal(isTrackTickProcessed({
    status: 200,
    body: JSON.stringify({ processed_count: 1, session_updated: false }),
  }), true);
  assert.equal(isTrackTickProcessed({
    status: 200,
    body: JSON.stringify({ processed_count: 0, session_updated: true }),
  }), true);
});

// DEV-674: deferred git resolution must ship with NO project name, and
// workspace_path follows the resolved workspace root (git root or session cwd).
const runtimeExports = require('./runtime');

const dev674Stream = {
  streamId: 's-674',
  parentStreamId: null,
  rootStreamId: 's-674',
  throttleId: 's-674',
  isSubagent: false,
  isParallel: false,
  subagentType: null,
  gitBranch: null,
  task: null,
};

test('resolveRepo mirrors the git context and never basename-guesses on deferral (DEV-674)', () => {
  const named = runtimeExports.resolveRepo(
    { cwd: '/users/dev/projects/example/sub' },
    dev674Stream,
    { resolution: 'git', repoName: 'example', branch: 'main' }
  );
  assert.deepEqual(named, { branch: 'main', repo_name: 'example' });

  const deferred = runtimeExports.resolveRepo(
    { cwd: '/users/dev/projects/example/sub' },
    dev674Stream,
    { resolution: 'deferred', repoName: null, branch: null }
  );
  assert.deepEqual(deferred, { branch: null, repo_name: null });
});

test('buildTrackTickRequest ships workspace_path from a cwd-resolved workspace with no git root (DEV-674)', () => {
  const payload = buildTrackTickRequest(
    'UserPromptSubmit',
    { thread_id: 't-674' },
    dev674Stream,
    { branch: null, repo_name: 'my-notes' },
    {
      repoUrl: null,
      repoFullName: null,
      workspaceFingerprint: 'fp-674',
      gitRoot: null,
      workspacePath: '/users/dev/plain/my-notes',
      resolution: 'cwd',
    }
  );
  assert.equal(payload.workspace_path, '/users/dev/plain/my-notes');
  assert.equal(payload.workspace_fingerprint, 'fp-674');
});

test('deferred resolution ships no workspace_path, no fingerprint, no project name (DEV-674)', () => {
  const payload = buildTrackTickRequest(
    'UserPromptSubmit',
    { thread_id: 't-675' },
    dev674Stream,
    { branch: null, repo_name: null },
    {
      repoUrl: null,
      repoFullName: null,
      workspaceFingerprint: null,
      gitRoot: null,
      workspacePath: null,
      resolution: 'deferred',
      resolutionFailure: 'git_unavailable',
    }
  );
  assert.equal(payload.workspace_path, undefined);
  assert.equal(payload.workspace_fingerprint, undefined);
  assert.equal(payload.ticks[0].project_name, undefined);
});

// --- DEV-936 F1: the payload must be a pure function of the queued envelope ---
// Envelopes queue RAW hook input, so the payload is assembled at SHIP time. When
// request_key and timestamp came from Date.now() at that moment, re-sending the
// same envelope minted a fresh request_key and the backend counted the activity
// twice — the dead-letter replay had no idempotency to rely on.

const IDEMPOTENCY_ENVELOPE = {
  id: '0f8c4a1e-1111-4222-8333-444455556666',
  captured_at: '2026-08-14T07:00:00.000Z',
};

function buildTwice(hookEvent, input, stream, envelope) {
  const repo = { repo_name: 'widget', branch: 'main' };
  const gitContext = { repoUrl: null, repoFullName: null, workspaceFingerprint: null, workspacePath: null, gitRoot: null };
  const first = buildTrackTickRequest(hookEvent, input, stream, repo, gitContext, envelope);
  const second = buildTrackTickRequest(hookEvent, input, stream, repo, gitContext, envelope);
  return [first.ticks[0].activity_context.ai_tool, second.ticks[0].activity_context.ai_tool];
}

test('the same envelope built twice yields an identical request_key and timestamp (DEV-936)', () => {
  const input = { thread_id: 'thread-936-idem', turn_id: 'turn-1', tool_name: 'Bash' };
  const stream = { streamId: 'turn-1', parentStreamId: null, rootStreamId: 'thread-936-idem', isSubagent: false };

  const [first] = buildTwice('PostToolUse', input, stream, IDEMPOTENCY_ENVELOPE);
  // Rebuild after wall-clock time has moved on, which is exactly what a replay
  // hours or days later does.
  const before = Date.now;
  Date.now = () => before() + 90_000;
  let second;
  try {
    [, second] = buildTwice('PostToolUse', input, stream, IDEMPOTENCY_ENVELOPE);
  } finally {
    Date.now = before;
  }

  assert.equal(first.request_key, second.request_key, 'request_key must not move with ship time');
  assert.equal(first.timestamp, second.timestamp, 'timestamp must not move with ship time');
  assert.equal(first.runtime_started_at, second.runtime_started_at);
  assert.equal(first.runtime_ended_at, second.runtime_ended_at);
});

test('the tick is stamped at capture time, not at reconnect time (DEV-936)', () => {
  const input = { thread_id: 'thread-936-idem', turn_id: 'turn-1', tool_name: 'Bash' };
  const stream = { streamId: 'turn-1', parentStreamId: null, rootStreamId: 'thread-936-idem', isSubagent: false };

  const [aiTool] = buildTwice('PostToolUse', input, stream, IDEMPOTENCY_ENVELOPE);

  // A six-day-old replayed tick must be recorded when it happened.
  assert.equal(aiTool.timestamp, IDEMPOTENCY_ENVELOPE.captured_at);
  assert.equal(aiTool.runtime_started_at, IDEMPOTENCY_ENVELOPE.captured_at);
  assert.ok(
    aiTool.request_key.includes(IDEMPOTENCY_ENVELOPE.id),
    `request_key must be keyed on the envelope id, got ${aiTool.request_key}`
  );
});

test('two distinct envelopes for the same stream still get distinct request_keys (DEV-936)', () => {
  const input = { thread_id: 'thread-936-idem', turn_id: 'turn-1', tool_name: 'Bash' };
  const stream = { streamId: 'turn-1', parentStreamId: null, rootStreamId: 'thread-936-idem', isSubagent: false };

  const [a] = buildTwice('PostToolUse', input, stream, IDEMPOTENCY_ENVELOPE);
  const [b] = buildTwice('PostToolUse', input, stream, {
    id: '99999999-1111-4222-8333-444455556666',
    captured_at: IDEMPOTENCY_ENVELOPE.captured_at,
  });

  assert.notEqual(a.request_key, b.request_key);
});

test('an envelope-less build still works and falls back to ship time (DEV-936)', () => {
  const input = { thread_id: 'thread-936-idem', turn_id: 'turn-1', tool_name: 'Bash' };
  const stream = { streamId: 'turn-1', parentStreamId: null, rootStreamId: 'thread-936-idem', isSubagent: false };

  const [aiTool] = buildTwice('PostToolUse', input, stream, undefined);

  assert.ok(aiTool.request_key, 'the legacy 5-arg call must not throw');
  assert.ok(Number.isFinite(Date.parse(aiTool.timestamp)));
});

test('the Codex hook event timestamp keeps precedence over captured_at and stays replay-stable (DEV-936)', () => {
  const input = {
    thread_id: 'thread-936-r3',
    turn_id: 'turn-1',
    tool_name: 'Bash',
    timestamp: '2026-04-18T10:00:00.000Z',
  };
  const stream = { streamId: 'turn-1', parentStreamId: null, rootStreamId: 'thread-936-r3', isSubagent: false };

  const [first] = buildTwice('PostToolUse', input, stream, IDEMPOTENCY_ENVELOPE);
  const before = Date.now;
  Date.now = () => before() + 90_000;
  let second;
  try {
    [, second] = buildTwice('PostToolUse', input, stream, IDEMPOTENCY_ENVELOPE);
  } finally {
    Date.now = before;
  }

  // The hook's own event time is the most accurate clock we get, and it is
  // frozen in the envelope, so precedence costs nothing in replay stability.
  assert.equal(first.timestamp, '2026-04-18T10:00:00.000Z');
  assert.notEqual(first.timestamp, IDEMPOTENCY_ENVELOPE.captured_at);
  assert.equal(first.timestamp, second.timestamp);
  assert.equal(first.request_key, second.request_key);
});

// Codex Thread.name wins, then shell (t3 code / Demuxx) titles are the fallback.
const runtimeModule = require('./runtime');
const SHELL_INPUT = { thread_id: 'thread-shell', turn_id: 'turn-1', cwd: '/tmp/example', timestamp: '2026-08-24T10:00:00.000Z' };
const SHELL_REPO = { branch: 'main', repo_name: 'example' };
const SHELL_NO_GIT = { repoUrl: null, repoFullName: null, workspaceFingerprint: null };

test('buildTrackTickRequest carries Codex Thread.name and its source', () => {
  runtimeModule.setCodexTitleResolver((threadId) => (threadId === 'thread-shell' ? { title: 'Fix authentication flow', source: 'codex' } : null));
  runtimeModule.setShellTitleResolver(() => ({ title: 'Shell fallback', source: 't3code' }));
  try {
    const named = buildTrackTickRequest('UserPromptSubmit', SHELL_INPUT, resolveStream('UserPromptSubmit', SHELL_INPUT), SHELL_REPO, SHELL_NO_GIT);
    const aiTool = named.ticks[0].activity_context.ai_tool;
    assert.equal(aiTool.stream_title, 'Fix authentication flow');
    assert.equal(aiTool.stream_title_source, 'codex');
  } finally {
    runtimeModule.setCodexTitleResolver(() => null);
    runtimeModule.setShellTitleResolver(() => null);
  }
});

test('buildTrackTickRequest falls back to the shell title when Codex has no name', () => {
  runtimeModule.setCodexTitleResolver(() => null);
  runtimeModule.setShellTitleResolver((threadId) => (threadId === 'thread-shell-fallback' ? { title: 'Test Thread Rename', source: 't3code' } : null));
  try {
    const fallbackInput = { ...SHELL_INPUT, thread_id: 'thread-shell-fallback' };
    const named = buildTrackTickRequest('UserPromptSubmit', fallbackInput, resolveStream('UserPromptSubmit', fallbackInput), SHELL_REPO, SHELL_NO_GIT);
    const aiTool = named.ticks[0].activity_context.ai_tool;
    assert.equal(aiTool.stream_title, 'Test Thread Rename');
    assert.equal(aiTool.stream_title_source, 't3code');

    const plainInput = { ...SHELL_INPUT, thread_id: 'thread-plain' };
    const unnamed = buildTrackTickRequest('UserPromptSubmit', plainInput, resolveStream('UserPromptSubmit', plainInput), SHELL_REPO, SHELL_NO_GIT);
    assert.equal(unnamed.ticks[0].activity_context.ai_tool.stream_title, undefined);
    assert.equal(unnamed.ticks[0].activity_context.ai_tool.stream_title_source, undefined);
  } finally {
    runtimeModule.setCodexTitleResolver(() => null);
    runtimeModule.setShellTitleResolver(() => null);
  }
});

test('shell title lookups are cached per thread, negative answers included', () => {
  let calls = 0;
  runtimeModule.setCodexTitleResolver(() => null);
  runtimeModule.setShellTitleResolver(() => {
    calls += 1;
    return null;
  });
  try {
    const stream = resolveStream('PostToolUse', { thread_id: 'thread-cache', turn_id: 'turn-2', tool_name: 'Bash' });
    runtimeModule.shellTitleFor(stream);
    runtimeModule.shellTitleFor(stream);
    assert.equal(calls, 1);
  } finally {
    runtimeModule.setCodexTitleResolver(() => null);
    runtimeModule.setShellTitleResolver(() => null);
  }
});

test('Codex names are refreshed on every hook so a rename is not stale', () => {
  let title = 'Before rename';
  runtimeModule.setCodexTitleResolver(() => ({ title, source: 'codex' }));
  try {
    const stream = resolveStream('UserPromptSubmit', { thread_id: 'thread-rename', turn_id: 'turn-1' });
    assert.equal(runtimeModule.streamTitleFor(stream).title, 'Before rename');
    title = 'After rename';
    assert.equal(runtimeModule.streamTitleFor(stream).title, 'After rename');
  } finally {
    runtimeModule.setCodexTitleResolver(() => null);
  }
});

test('the first prompt is the last title fallback, and only with the opt-in (DEV-1260)', () => {
  runtimeModule.setCodexTitleResolver(() => null);
  runtimeModule.setShellTitleResolver(() => null);
  runtimeModule.setPromptTitleResolver(() => ({ title: 'Rename the billing cron job', source: 'first_prompt' }));
  try {
    // Opted out by default: the temp HOME has no daemon-config.json.
    const quietInput = { ...SHELL_INPUT, thread_id: 'thread-prompt-off' };
    const quiet = buildTrackTickRequest('UserPromptSubmit', quietInput, resolveStream('UserPromptSubmit', quietInput), SHELL_REPO, SHELL_NO_GIT);
    assert.equal(quiet.ticks[0].activity_context.ai_tool.stream_title, undefined);
    assert.ok(!JSON.stringify(quiet).includes('Rename the billing cron job'));

    process.env.DEVCLOCKED_TRACK_SESSION_TITLES = '1';
    const namedInput = { ...SHELL_INPUT, thread_id: 'thread-prompt-on' };
    const named = buildTrackTickRequest('UserPromptSubmit', namedInput, resolveStream('UserPromptSubmit', namedInput), SHELL_REPO, SHELL_NO_GIT);
    const aiTool = named.ticks[0].activity_context.ai_tool;
    assert.equal(aiTool.stream_title, 'Rename the billing cron job');
    assert.equal(aiTool.stream_title_source, 'first_prompt');

    // A shell title still outranks it.
    runtimeModule.setShellTitleResolver(() => ({ title: 'Shell fallback', source: 't3code' }));
    const shellInput = { ...SHELL_INPUT, thread_id: 'thread-prompt-outranked' };
    const shellNamed = buildTrackTickRequest('UserPromptSubmit', shellInput, resolveStream('UserPromptSubmit', shellInput), SHELL_REPO, SHELL_NO_GIT);
    assert.equal(shellNamed.ticks[0].activity_context.ai_tool.stream_title, 'Shell fallback');
  } finally {
    delete process.env.DEVCLOCKED_TRACK_SESSION_TITLES;
    runtimeModule.setCodexTitleResolver(() => null);
    runtimeModule.setShellTitleResolver(() => null);
    runtimeModule.setPromptTitleResolver(() => null);
  }
});

test('all thread names stay on the host when DEVCLOCKED_TRACK_SESSION_TITLES=0', () => {
  process.env.DEVCLOCKED_TRACK_SESSION_TITLES = '0';
  runtimeModule.setCodexTitleResolver(() => ({ title: 'Should not ship', source: 'codex' }));
  runtimeModule.setShellTitleResolver(() => ({ title: 'Should not ship', source: 'demuxx' }));
  try {
    assert.equal(runtimeModule.streamTitleFor(resolveStream('PostToolUse', { thread_id: 'thread-off', tool_name: 'Bash' })), null);
  } finally {
    delete process.env.DEVCLOCKED_TRACK_SESSION_TITLES;
    runtimeModule.setCodexTitleResolver(() => null);
    runtimeModule.setShellTitleResolver(() => null);
  }
});

test('UserPromptSubmit stamps human_presence and nothing else does (DEV-1258)', () => {
  const stream = resolveStream('UserPromptSubmit', { thread_id: 'thread-1258', turn_id: 'turn-1' });
  const repo = { branch: 'main', repo_name: 'example' };
  const noGit = { repoUrl: null, repoFullName: null, workspaceFingerprint: null };

  const prompt = buildTrackTickRequest(
    'UserPromptSubmit',
    { thread_id: 'thread-1258', turn_id: 'turn-1', cwd: '/tmp', prompt: 'never serialised' },
    stream,
    repo,
    noGit
  );
  assert.equal(prompt.ticks[0].activity_context.human_presence, true);
  assert.equal(JSON.stringify(prompt).includes('never serialised'), false);

  const tool = buildTrackTickRequest(
    'PostToolUse',
    { thread_id: 'thread-1258', turn_id: 'turn-1', tool_name: 'Bash' },
    stream,
    repo,
    noGit
  );
  assert.equal('human_presence' in tool.ticks[0].activity_context, false);
});

const DEMUXX_AGENT_PROMPTS = [
  '[demuxx:auto v1 kind=thread]\nrun the migration',
  '[demuxx:auto v1 kind=schedule]\nnightly sweep',
  '[demuxx:auto v1 kind=system]\nresume',
  'Ultrathink: [demuxx:auto v1 kind=thread]\nbody',
  'Ultrathink:[demuxx:auto v1 kind=thread]',
  '[demuxx:auto v1]',
];
const DEMUXX_HUMAN_PROMPTS = [
  'fix the login bug',
  'please look at [demuxx:auto v1 kind=thread]',
  '\n[demuxx:auto v1 kind=thread]',
  '  [demuxx:auto v1 kind=thread]',
  '/hello [demuxx:auto v1 kind=thread]',
  '$skill [demuxx:auto v1 kind=thread]',
  '[demuxx:auto v2 kind=thread]',
  '[demuxx:autox v1]',
  '[demuxx:auto v10]',
];

test('isAgentSentPrompt flags Demuxx agent-sent prompts only at the raw start (DEV-1424)', () => {
  const { isAgentSentPrompt } = runtimeModule;
  for (const prompt of DEMUXX_AGENT_PROMPTS) assert.equal(isAgentSentPrompt(prompt), true, prompt);
  for (const prompt of DEMUXX_HUMAN_PROMPTS) assert.equal(isAgentSentPrompt(prompt), false, prompt);
  assert.equal(isAgentSentPrompt(undefined), false);
  assert.equal(isAgentSentPrompt(null), false);
  assert.equal(isAgentSentPrompt(['[demuxx:auto v1]']), false);
});

test('a Demuxx agent-sent prompt ships the same tick minus human_presence (DEV-1424)', () => {
  const { isAgentSentPrompt } = runtimeModule;
  const stream = resolveStream('UserPromptSubmit', { thread_id: 'thread-demuxx', turn_id: 'turn-1' });
  const repo = { branch: 'main', repo_name: 'example' };
  const noGit = { repoUrl: null, repoFullName: null, workspaceFingerprint: null };
  const build = (capture) => buildTrackTickRequest(
    'UserPromptSubmit',
    {
      thread_id: 'thread-demuxx',
      turn_id: 'turn-1',
      cwd: '/tmp',
      timestamp: '2026-11-30T10:00:00.000Z',
      ...(capture ? { devclocked_capture: capture } : {}),
    },
    stream,
    repo,
    noGit
  );
  const fromPrompt = (prompt) => build({ synthetic_prompt: isAgentSentPrompt(prompt) });

  for (const prompt of DEMUXX_HUMAN_PROMPTS) {
    assert.equal(fromPrompt(prompt).ticks[0].activity_context.human_presence, true, prompt);
  }
  // Envelopes queued before track.js stamped the capture keep the old behaviour.
  assert.equal(build(undefined).ticks[0].activity_context.human_presence, true);
  assert.equal(build({}).ticks[0].activity_context.human_presence, true);

  const typed = fromPrompt('fix the login bug');
  delete typed.ticks[0].activity_context.human_presence;
  for (const prompt of DEMUXX_AGENT_PROMPTS) {
    const tagged = fromPrompt(prompt);
    assert.equal('human_presence' in tagged.ticks[0].activity_context, false, prompt);
    assert.deepEqual(tagged, typed, prompt);
  }
});
