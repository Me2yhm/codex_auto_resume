const assert = require('node:assert/strict');
const test = require('node:test');
const { createControllerHarness, readRecoverySlot, writeRecoverySlot } = require('./helpers/controllerHarness');
const KEY = 'codexAutoResume.armed';
const NOW = 1_900_000_000_000;
const THREAD = 'input-aware-work';
const quota = (available = true) => ({ ordinaryUsageAllowed: available, rateLimits: {
  primary: { usedPercent: available ? 5 : 100, windowDurationMins: 300, resetsAt: (NOW + 3600000) / 1000 },
  secondary: null, rateLimitReachedType: available ? null : 'workspace_member_credits_depleted',
} });
const user = (id, text = 'Full original prompt\nOffline only. CTP requires separate authorization.') => ({ type: 'userMessage', id, content: [{ type: 'text', text, text_elements: [] }] });
const turn = (id = 'failed-input', progress = false) => ({ id, status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' },
  startedAt: NOW / 1000, completedAt: NOW / 1000, itemsView: 'full', items: [user(`message-${id}`), ...(progress ? [{ type: 'commandExecution', id: `progress-${id}`, status: 'completed' }] : [])] });

function setup(t, options = {}) {
  let now = NOW;
  t.mock.method(Date, 'now', () => now);
  let turns = options.turns ?? [turn()];
  let rates = quota(options.available !== false);
  let failHistory = false;
  const sent = [];
  const previews = [];
  const h = createControllerHarness({
    workspaceState: options.workspaceState,
    workspaceValues: { [KEY]: { threadId: THREAD, cwd: '/workspace', armedAtMs: NOW - 60000,
      resetAtMs: NOW + 3600000, reason: 'usageLimitExceeded', interruptedTurnId: turns[0].id, ...options.armed } },
    configuration: { 'codexAutoResume.inputRecovery.enabled': true,
      'codexAutoResume.inputRecovery.userOnlyPolicy': options.policy ?? 'review',
      'codexAutoResume.resumePrompt': 'CONTINUE_EXISTING_WORK',
    },
    mocks: { './officialCodexUi': { async sendTurnThroughOfficialCodexUi(threadId, prompt, output, prefix, overrides, guard) {
      await options.onDiscovery?.(h);
      await guard?.();
      sent.push({ threadId, prompt, prefix, overrides });
      if (options.ambiguous) throw new Error('acknowledgement lost');
      return options.sent !== false;
    } } },
    request(method, params) {
      if (method === 'account/rateLimits/read') {
        if (rates instanceof Error) throw rates;
        return rates;
      }
      if (method === 'thread/turns/list') {
        if (params.itemsView === 'full' && failHistory) throw new Error('full history unavailable');
        return { data: turns, nextCursor: null };
      }
      if (method === 'thread/list') return { data: [{ id: THREAD, cwd: '/workspace', updatedAt: now / 1000, source: 'vscode', status: { type: 'inactive' } }], nextCursor: null };
      throw new Error(method);
    },
  });
  h.vscode.workspace.openTextDocument = async doc => { previews.push(doc); return doc; };
  h.vscode.window.showTextDocument = async () => {};
  h.controller.waitForNewTurn = async () => undefined;
  h.controller.observeTrackedResumeAttempt = async () => {};
  t.after(h.dispose);
  return Object.assign(h, {
    sent, previews,
    state: () => readRecoverySlot(h.context.workspaceState, KEY),
    advance(ms = 10000) { now += ms; },
    setTurns(value) { turns = value; },
    setQuota(value) { rates = value; },
    failHistory(value = true) { failHistory = value; },
    choose(callback) { h.vscode.window.showWarningMessage = async (message, options, ...choices) => choices.length ? callback(choices, h) : undefined; },
  });
}

test('default user-only behavior saves exact input and never substitutes a generic continuation', async t => {
  const h = setup(t);
  await h.tick(); h.advance(60000); await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.state().recoveryPlan.inputs[0].content[0].text, user('m').content[0].text);
  await h.controller.showStatus();
  assert.ok(h.vscode.messages.some(x => x.message.includes('needs review')));
});

test('progressed quota failure keeps the default continuation and two-read confirmation', async t => {
  const h = setup(t, { turns: [turn('work', true)] });
  await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].prompt, 'CONTINUE_EXISTING_WORK');
  assert.equal(h.sent[0].threadId, THREAD);
});

test('opt-in user-only replay preserves exact whitespace, question and answer on the original thread', async t => {
  const source = turn(); source.items[0].content[0].text = '  Question: authorize simulation?\n\nOffline only; authorize CTP separately.  ';
  const h = setup(t, { turns: [source], policy: 'replayStableUserOnly' });
  await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 0);
  h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].prompt, source.items[0].content[0].text);
  assert.equal(h.state().replayAttempts, 1);
});

test('late quota-rejected answer updates an already Armed task before quota reset', async t => {
  const old = turn('old-task', true);
  const h = setup(t, { turns: [old], available: false });
  await h.tick();
  const answer = turn('new-answer'); answer.items[0].content[0].text = 'Do not connect; offline only.';
  h.setTurns([answer, old]); h.advance(); await h.tick();
  assert.equal(h.state().interruptedTurnId, answer.id);
  assert.equal(h.state().recoveryPlan.inputs[0].content[0].text, 'Do not connect; offline only.');
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.sent.length, 0);
});

test('explicit review queues a replay but cannot bypass blocked quota', async t => {
  const h = setup(t, { available: false });
  await h.tick();
  h.choose(choices => choices[0]);
  await h.controller.reviewRecoveryInput();
  assert.equal(h.state().recoveryPlan.action, 'replay_input');
  assert.equal(h.sent.length, 0);
  h.advance(); await h.tick(); assert.equal(h.sent.length, 0);
  h.setQuota(quota()); h.advance(); await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].prompt, user('m').content[0].text);
});

test('an edited input while the review dialog is open invalidates the stale choice', async t => {
  const h = setup(t);
  await h.tick();
  h.choose(choices => { const changed = turn(); changed.items[0].content[0].text = 'REVISED'; h.setTurns([changed]); return choices[0]; });
  await h.controller.reviewRecoveryInput();
  assert.equal(h.state().recoveryPlan.approval, undefined);
  assert.equal(h.sent.length, 0);
});

test('source changed during owner discovery cancels known-unsent replay instead of sending old input', async t => {
  const h = setup(t, { policy: 'replayStableUserOnly', onDiscovery() {
    const changed = turn('new-answer'); changed.items[0].content[0].text = 'Cancel prior task'; h.setTurns([changed]);
  } });
  await h.tick(); h.advance(); await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().dispatchPending, undefined);
  assert.equal(h.state().replayAttempts, undefined);
});

test('Disable during owner discovery cancels an input replay', async t => {
  const h = setup(t, { policy: 'replayStableUserOnly', onDiscovery: current => current.controller.disable() });
  await h.tick(); h.advance(); await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state(), undefined);
});

test('full-history failure retains saved input and blocks even an approved replay', async t => {
  const h = setup(t);
  await h.tick(); h.choose(choices => choices[0]); await h.controller.reviewRecoveryInput();
  h.failHistory(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().recoveryPlan.stale, true);
  assert.equal(h.state().recoveryPlan.inputs.length, 1);
});

test('ambiguous delivery keeps the dispatch fence and does not replay again', async t => {
  const h = setup(t, { policy: 'replayStableUserOnly', ambiguous: true });
  await h.tick(); h.advance(); await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.ok(h.state().dispatchPending);
  h.advance(60000); await h.tick();
  assert.equal(h.sent.length, 1);
});

test('replayed input that later performs work and exhausts quota is reclassified as continue', async t => {
  const h = setup(t, { policy: 'replayStableUserOnly' });
  await h.tick(); h.advance(); await h.tick(); h.advance(); await h.tick();
  const attempted = { ...h.state(), resumeTurnId: 'executed-replay', dispatchPending: undefined };
  await writeRecoverySlot(h.context.workspaceState, KEY, attempted);
  h.setTurns([turn('executed-replay', true)]);
  h.setQuota(quota(false)); h.advance(); await h.tick();
  assert.equal(h.state().interruptedTurnId, 'executed-replay');
  h.advance(); await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'continue');
  assert.equal(h.state().replayAttempts, 0);
  h.setQuota(quota()); h.advance(); await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent[1].prompt, 'CONTINUE_EXISTING_WORK');
});

test('multiple rejected inputs remain held and all are preserved', async t => {
  const h = setup(t, { turns: [turn('constraints'), turn('original')], policy: 'replayStableUserOnly' });
  await h.tick(); h.advance(60000); await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().recoveryPlan.reason, 'multiple_unresolved_inputs');
  assert.equal(h.state().recoveryPlan.inputs.length, 2);
});

test('native/user continuation already running is followed without replaying prior input', async t => {
  const work = { ...turn('manual', true), status: 'inProgress', error: null };
  const h = setup(t, { turns: [work], armed: { interruptedTurnId: 'old' } });
  await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().resumeTurnId, 'manual');
});

test('inProgress lifecycle without recorded progress cannot disarm an input-aware attempt', async t => {
  const source = { ...turn('allocated'), status: 'inProgress', error: null };
  const h = setup(t, { turns: [source], armed: { resumeTurnId: source.id, resumeInProgressSinceMs: NOW - 60000 } });
  await h.tick(); h.advance(60000); await h.tick();
  assert.ok(h.state());
  assert.equal(h.state().resumeInProgressSinceMs, undefined);
  assert.equal(h.sent.length, 0);
});

test('completion while a newer user input has quota-failed retains the exact conversation', async t => {
  const old = { ...turn('completed-work', true), status: 'completed', error: null };
  const next = turn('late-answer');
  const h = setup(t, { turns: [next, old], armed: { resumeTurnId: old.id } });
  await h.tick();
  assert.equal(h.state().interruptedTurnId, next.id);
  assert.equal(h.state().recoveryPlan.candidate, 'replay_input');
  assert.equal(h.sent.length, 0);
});

test('read-only evidence report excludes raw input and invokes no sender', async t => {
  const source = turn(); source.items[0].content[0].text = 'secret=NEVER_PRINT';
  const h = setup(t, { turns: [source] });
  await h.controller.inspectRecoveryInput();
  assert.equal(h.sent.length, 0);
  assert.equal(h.previews[0].content.includes('NEVER_PRINT'), false);
  assert.equal(h.logs.join('\n').includes('NEVER_PRINT'), false);
});

test('manual Resume Now does not replace unresolved input with a generic prompt', async t => {
  const h = setup(t);
  await h.tick(); await h.controller.resumeNow();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
});

test('accepted replay lineage is attached only to an observed matching input', async t => {
  const original = turn('original');
  const h = setup(t, { turns: [original], policy: 'replayStableUserOnly' });
  await h.tick(); h.advance(); await h.tick(); h.advance(); await h.tick();
  const retry = turn('retry', true);
  h.setTurns([retry, original]);
  await h.controller.trackResumeTurn(h.state(), retry);
  assert.equal(h.state().replaySourceTurnId, 'original');
  assert.equal(h.state().replayTurnId, 'retry');
  h.advance(); await h.tick(); // explicit failure rearms the retried turn
  h.advance(); await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'continue');
});

test('a different newer user message is never assigned the automatic replay lineage', async t => {
  const original = turn('original');
  const h = setup(t, { turns: [original], policy: 'replayStableUserOnly' });
  await h.tick(); h.advance(); await h.tick(); h.advance(); await h.tick();
  const reply = turn('reply'); reply.items[0].content[0].text = 'New user instruction, not the replay';
  h.setTurns([reply, original]);
  await h.controller.trackResumeTurn(h.state(), reply);
  assert.equal(h.state().replaySourceTurnId, undefined);
  h.advance(); await h.tick(); h.advance(); await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.state().recoveryPlan.inputs.length, 2);
});

test('reload preserves an approved input and sends only after fresh quota confirmation', async t => {
  const old = setup(t, { available: false });
  await old.tick(); old.choose(choices => choices[0]); await old.controller.reviewRecoveryInput();
  const saved = JSON.parse(JSON.stringify(old.state()));
  old.dispose();
  const next = setup(t, { armed: saved });
  await next.tick(); assert.equal(next.sent.length, 0);
  next.advance(); await next.tick();
  assert.equal(next.sent.length, 1);
  assert.equal(next.sent[0].prompt, user('m').content[0].text);
});

test('reload preserves an ambiguous dispatch and cannot replay its saved input again', async t => {
  const old = setup(t, { policy: 'replayStableUserOnly', ambiguous: true });
  await old.tick(); old.advance(); await old.tick(); old.advance(); await old.tick();
  const saved = JSON.parse(JSON.stringify(old.state()));
  old.dispose();
  const next = setup(t, { armed: saved });
  await next.tick(); next.advance(60000); await next.tick();
  assert.equal(next.sent.length, 0);
  assert.ok(next.state().dispatchPending);
});

test('automatic replay attempt cap survives restoration of Armed state', async t => {
  const h = setup(t, { policy: 'replayStableUserOnly', armed: { replayAttempts: 2 } });
  await h.tick(); h.advance(60000); await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().recoveryPlan.reason, 'automatic_replay_limit');
});

test('manual Stop on a newer turn never authorizes a replay or a generic continuation', async t => {
  const h = setup(t, { turns: [{ ...turn('manual-stop'), status: 'interrupted', error: null }], armed: { interruptedTurnId: 'previous' } });
  await h.tick(); h.advance(60000); await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().recoveryPlan.reason, 'latest_turn_not_quota_failed');
});

test('quota read failure during confirmation cancels a queued approved replay', async t => {
  const h = setup(t);
  await h.tick(); h.choose(choices => choices[0]); await h.controller.reviewRecoveryInput();
  await h.tick(); h.advance(); h.setQuota(new Error('offline')); await h.tick();
  assert.equal(h.sent.length, 0);
  h.setQuota(quota()); h.advance(); await h.tick(); assert.equal(h.sent.length, 0);
  h.advance(); await h.tick(); assert.equal(h.sent.length, 1);
});

test('full read fails during owner preflight: release only the definitely unsent claim', async t => {
  const h = setup(t, { policy: 'replayStableUserOnly', onDiscovery() { h.failHistory(); } });
  await h.tick(); h.advance(); await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().dispatchPending, undefined);
  assert.equal(h.state().replayAttempts, undefined);
});

test('completed resumed work can still disarm normally in input-aware mode', async t => {
  const done = { ...turn('done', true), status: 'completed', error: null };
  const h = setup(t, { turns: [done], armed: { resumeTurnId: done.id } });
  await h.tick();
  assert.equal(h.state(), undefined);
  assert.equal(h.sent.length, 0);
});

test('structured original input is not flattened by the user-review command', async t => {
  const source = turn(); source.items[0].content.push({ type: 'localImage', path: '/tmp/private.png' });
  const h = setup(t, { turns: [source], policy: 'replayStableUserOnly' });
  await h.tick(); h.choose(choices => choices[0]); await h.controller.reviewRecoveryInput();
  h.advance(60000); await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().recoveryPlan.inputs[0].content.length, 2);
  assert.equal(h.state().recoveryPlan.reason, 'unsupported_structured_input');
});

test('same-turn new steering input is not confirmed by execution from before that input', async t => {
  const steered = { ...turn('steered', true), status: 'inProgress', error: null };
  steered.items.push(user('new-steering-input', 'New constraint'));
  const h = setup(t, { turns: [steered], armed: { resumeTurnId: steered.id, resumeInProgressSinceMs: NOW - 60000 } });
  await h.tick();
  assert.ok(h.state());
  assert.equal(h.state().resumeInProgressSinceMs, undefined);
  assert.equal(h.sent.length, 0);
});


test('a newer quota-rejected answer supersedes an older interrupted-null verification', async t => {
  const old = { ...turn('old-attempt', true), status: 'interrupted', error: null };
  const answer = turn('new-answer'); answer.items[0].content[0].text = 'Offline only, not additional authorization.';
  const h = setup(t, { turns: [answer, old], armed: { resumeTurnId: old.id, interruptedTurnId: 'earlier' }, available: false });
  await h.tick();
  assert.equal(h.state().resumeTurnId, undefined);
  assert.equal(h.state().interruptedTurnId, answer.id);
  assert.equal(h.state().recoveryPlan.inputs[0].content[0].text, answer.items[0].content[0].text);
  assert.equal(h.sent.length, 0);
});

test('disabling the input-aware setting cannot bypass an already saved review', async t => {
  const h = setup(t);
  await h.tick();
  h.vscode.configuration['codexAutoResume.inputRecovery.enabled'] = false;
  h.advance(60000); await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.sent.length, 0);
});


test('the real TXT-backed prompt replays the original body with separate attachment metadata after review', async t => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-replay-ui-'));
  const dir = path.join(home, 'attachments', '0a3f824f-592f-4ac1-ba7b-b5d6fd8aadd3');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'Pasted text.txt');
  const plan = '调研计划\n只读，严禁运行生产交易\n'.repeat(100);
  await fs.writeFile(file, plan);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const original = '# Files pasted by the user:\n\n## "Optimizer 调研计划": ' +
    file + '\n\n## My request:\n先只读调研，不连接实盘。\n';
  const failed = turn(); failed.items[0].content[0].text = original;
  const h = setup(t, { turns: [failed], available: false });
  await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.state().recoveryPlan.attachmentIntegrity.status, 'verified');
  assert.equal(h.state().recoveryPlan.pastedTxtSnapshots[0].text, plan);
  await h.controller.inspectRecoveryInput();
  assert.equal(h.previews[0].content.includes(plan), false);
  assert.equal(h.previews[0].content.includes(file), false);
  h.choose(choices => choices[0]); await h.controller.reviewRecoveryInput();
  assert.equal(h.state().recoveryPlan.action, 'replay_input');
  assert.equal(h.sent.length, 0);
  h.setQuota(quota()); h.advance(); await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].threadId, THREAD);
  assert.equal(h.sent[0].prompt, original);
  assert.ok(!h.sent[0].prompt.includes(plan));
  assert.deepEqual(h.sent[0].overrides.attachments, [{
    label: "Optimizer 调研计划",
    path: file, fsPath: file, isPastedText: true,
  }]);
  assert.equal(h.state().replayAttempts, 1);
});

test('TXT modification during official owner discovery cancels a definitely-unsent replay', async t => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-replay-discovery-'));
  const dir = path.join(home, 'attachments', '0a3f824f-592f-4ac1-ba7b-b5d6fd8aadd3');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'Pasted text.txt');
  await fs.writeFile(file, 'PINNED REQUIREMENTS');
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const original = '# Files pasted by the user:\n\n## "plan": ' +
    file + '\n\n## My request:\nOffline only\n';
  const failed = turn(); failed.items[0].content[0].text = original;
  const h = setup(t, { turns: [failed], onDiscovery: async () => {
    await fs.writeFile(file, 'CHANGED, UNAPPROVED PLAN');
  } });
  await h.tick();
  h.choose(choices => choices[0]); await h.controller.reviewRecoveryInput();
  h.advance(); await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().dispatchPending, undefined);
  assert.equal(h.state().replayAttempts, 0);
  h.advance(); await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.state().recoveryPlan.reason, 'attachment_modified');
});

test('reloading with a pinned TXT snapshot refuses a missing original, without sending the naked path', async t => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-replay-reload-'));
  const dir = path.join(home, 'attachments', '0a3f824f-592f-4ac1-ba7b-b5d6fd8aadd3');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'Pasted text.txt');
  await fs.writeFile(file, 'PINNED PLAN');
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const failed = turn(); failed.items[0].content[0].text =
    '# Files pasted by the user:\n\n## "plan": ' + file + '\n\n## My request:\nOffline only\n';
  const h = setup(t, { turns: [failed], available: false });
  await h.tick(); h.choose(choices => choices[0]); await h.controller.reviewRecoveryInput();
  const saved = JSON.parse(JSON.stringify(h.state()));
  h.dispose();
  await fs.unlink(file);
  const next = setup(t, { turns: [failed], armed: saved });
  await next.tick();
  assert.equal(next.state().recoveryPlan.action, 'needs_review');
  assert.equal(next.state().recoveryPlan.reason, 'attachment_missing');
  next.setQuota(quota()); next.advance(); await next.tick(); next.advance(); await next.tick();
  assert.equal(next.sent.length, 0);
});


function answeredQuestionTurn() {
  const source = turn('confirmed-answer');
  const tag = 'send_user_' + 'message_question_reply';
  const reply = [{ questionItemId: JSON.stringify(['request_user_input_async', 'call_example', 0]),
    question: 'Where is the review evidence?', answer: '/tmp/fixture.zip' }];
  source.items = [
    user('initial-task', 'Read and finish the offline review.'),
    { type: 'agentMessage', id: 'question', text: 'Where is the evidence?',
      questions: [{ id: 'q1' }], status: 'completed' },
    { type: 'dynamicToolCall', id: 'call_example', tool: 'request_user_input_async', status: 'completed' },
    user('question-answer', '<' + tag + '>\n' + JSON.stringify(reply) + '\n</' + tag + '>\n'),
    { type: 'agentMessage', id: 'received', text: 'I received the path and will continue.' },
    { type: 'commandExecution', id: 'work', status: 'completed' },
  ];
  return source;
}

test('completed in-turn question response can resume without Review', async t => {
  const h = setup(t, { turns: [answeredQuestionTurn()] });
  await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'continue');
  assert.equal(h.state().recoveryPlan.reason, 'answered_question_followed_by_execution');
  h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].prompt, 'CONTINUE_EXISTING_WORK');
});

test('later unhandled instruction cannot be hidden by completed question flow', async t => {
  const source = answeredQuestionTurn();
  source.items.push(user('later-input', 'Additional unrelated instruction.'));
  const h = setup(t, { turns: [source] });
  await h.tick(); h.advance(); await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.sent.length, 0);
});

test('Inspect separates persisted continue from a fresh reclassification', async t => {
  const source = answeredQuestionTurn();
  const h = setup(t, { turns: [source], available: false });
  await h.tick();
  const saved = h.context.workspaceState.get('codexAutoResume.recoveryDecisionHistory');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].action, 'continue');
  h.setTurns([{ ...source, id: 'manual-turn', status: 'inProgress',
    error: null, items: [user('manual', 'Continue')] }]);
  await h.controller.inspectRecoveryInput();
  const report = JSON.parse(h.previews.at(-1).content);
  assert.equal(report.action, 'needs_review');
  assert.equal(report.reason, 'latest_turn_not_quota_failed');
  assert.equal(report.persistedRecovery.action, 'continue');
  assert.equal(report.persistedRecovery.reason, 'answered_question_followed_by_execution');
  assert.equal(report.recentRecoveryDecisions.at(-1).action, 'continue');
  assert.equal(h.sent.length, 0);
});

test('redacted decision history is bounded after repeated source changes', async t => {
  const h = setup(t, { available: false });
  for (let i = 0; i < 36; i += 1) {
    h.setTurns([turn('source-' + i)]);
    h.advance(); await h.tick();
  }
  const records = h.context.workspaceState.get('codexAutoResume.recoveryDecisionHistory');
  assert.equal(records.length, 32);
  assert.equal(records[0].sourceTurnId, 'source-4');
  assert.equal(records.at(-1).sourceTurnId, 'source-35');
  assert.equal(JSON.stringify(records).includes('CTP requires separate'), false);
});


test('Show Status does not promise Continue before the Armed input has been classified', async t => {
  const h = setup(t, { available: false });
  assert.equal(h.state().recoveryPlan, undefined);
  await h.controller.showStatus();
  assert.ok(h.vscode.messages.some(message => message.message.includes('classifying')));
  assert.ok(h.vscode.messages.every(message => !message.message.includes('continue existing work')));
  const bar = h.vscode.statusBars[0];
  assert.match(bar.text, /Classifying/);
});

test('a blocked pasted TXT is identified as a safety block rather than an actionable Review', async t => {
  const h = setup(t, { armed: {
    recoveryPlan: { action: 'needs_review', candidate: 'replay_input',
      reason: 'attachment_unsafe_reference', inputs: [], fingerprint: 'fixture',
      sourceTurnId: 'failed-input', evidence: [], version: 1,
      stableSinceMs: NOW, observedAtMs: NOW },
  }, available: false });
  await h.controller.showStatus();
  assert.ok(h.vscode.messages.some(message =>
    message.message.includes('attachment_unsafe_reference') &&
    message.message.includes('Review cannot bypass')));
  assert.match(h.vscode.statusBars[0].text, /TXT Blocked/);
  assert.equal(h.vscode.statusBars[0].command, 'codexAutoResume.inspectRecoveryInput');
});

test('Inspect uses the actual opt-in policy, discloses running host, and separates saved classification', async t => {
  const h = setup(t, { policy: 'replayStableUserOnly', available: false });
  await h.controller.inspectRecoveryInput();
  const report = JSON.parse(h.previews.at(-1).content);
  assert.equal(report.effectiveUserOnlyPolicy, 'replayStableUserOnly');
  assert.equal(report.effectiveInputRecoveryEnabled, true);
  assert.equal(report.extensionHostPlatform, process.platform);
  assert.equal(report.persistedRecovery.phase, 'classifying');
  assert.equal(report.persistedRecovery.action, null);
  assert.equal(report.reason, 'waiting_for_stable_full_history');
  assert.equal(report.action, 'needs_review');
});

test('Review in-flight warning is explicit; a parallel Inspect is read-only and shows dispatch pending', async t => {
  const source = turn('pending');
  const h = setup(t, { turns: [source], available: false, armed: {
    dispatchPending: { beforeTurnId: source.id, sentAtMs: NOW - 1000,
      hostClaimToken: 'local-test-claim' },
    recoveryPlan: {
      action: 'needs_review', candidate: 'replay_input', reason: 'attachment_unsafe_reference',
      inputs: [], fingerprint: 'test', sourceTurnId: source.id,
      version: 1, evidence: [], stableSinceMs: NOW, observedAtMs: NOW,
    },
  } });
  await h.controller.reviewRecoveryInput();
  assert.equal(h.previews.length, 0);
  assert.ok(h.vscode.messages.some(x =>
    x.message.includes('checking a pending dispatch') && x.message.includes('cannot be replaced')));
  await h.controller.showStatus();
  assert.ok(h.vscode.messages.some(x => x.message.includes('No duplicate will be sent')));
  await h.controller.inspectRecoveryInput();
  const report = JSON.parse(h.previews.at(-1).content);
  assert.equal(report.persistedRecovery.phase, 'dispatch_pending');
  assert.equal(report.persistedRecovery.action, 'needs_review');
  assert.equal(h.sent.length, 0);
});

test('Review without an Armed target reports absence rather than incorrectly claiming in-flight', async t => {
  const h = setup(t, { available: false });
  await writeRecoverySlot(h.context.workspaceState, KEY, undefined);
  await h.controller.reviewRecoveryInput();
  assert.equal(h.previews.length, 0);
  assert.ok(h.vscode.messages.some(x => x.message.includes('no Armed recovery target')));
});


test('changing replayStableUserOnly setting takes effect in Inspect without reloading the extension', async t => {
  const h = setup(t, { policy: 'review', available: false });
  await h.controller.inspectRecoveryInput();
  const before = JSON.parse(h.previews.at(-1).content);
  assert.equal(before.effectiveUserOnlyPolicy, 'review');
  assert.equal(before.reason, 'user_only_history_requires_review');

  h.vscode.configuration['codexAutoResume.inputRecovery.userOnlyPolicy'] = 'replayStableUserOnly';
  await h.controller.inspectRecoveryInput();
  const after = JSON.parse(h.previews.at(-1).content);
  assert.equal(after.effectiveUserOnlyPolicy, 'replayStableUserOnly');
  assert.equal(after.reason, 'waiting_for_stable_full_history');
  assert.equal(after.persistedRecovery.action, null);
});

test('quota-replayed input that executed and exhausted quota again sends only the default Continue', async t => {
  const original = turn('original-user-only');
  const replay = turn('replay-executed', true);
  const h = setup(t, { turns: [replay, original], policy: 'replayStableUserOnly', armed: {
    interruptedTurnId: replay.id, replayAttempts: 1,
  } });
  await h.tick();
  const chosen = h.state().recoveryPlan;
  assert.equal(chosen.action, 'continue');
  assert.equal(chosen.reason, 'replayed_input_followed_by_execution');
  assert.equal(chosen.inputs.length, 2);
  assert.equal(h.state().replayAttempts, 0);
  await h.controller.showStatus();
  assert.ok(h.vscode.messages.some(msg => msg.message.includes('continue existing work')));
  h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].threadId, THREAD);
  assert.equal(h.sent[0].prompt, 'CONTINUE_EXISTING_WORK');
  assert.deepEqual(h.sent[0].overrides, {});
});

test('duplicate pasted-TXT inputs that already executed continue without sending attachments again', async t => {
  const first = turn('first-rejected');
  const second = turn('second-exhausted', true);
  const raw = '# Files pasted by the user:\n\n' +
    '## "review plan": C:\\Users\\example\\.codex/attachments/' +
    'cfe468d2-bbed-4543-9d64-f01697f97142/Pasted text.txt\n\n' +
    '## My request:\nExecute the plan.\n';
  first.items[0].content[0].text = raw;
  second.items[0].content[0].text = raw;
  const h = setup(t, { turns: [second, first], policy: 'replayStableUserOnly' });
  await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'continue');
  assert.equal(h.state().recoveryPlan.reason, 'replayed_input_followed_by_execution');
  const records = h.context.workspaceState.get('codexAutoResume.recoveryDecisionHistory');
  assert.equal(records.at(-1).reason, 'replayed_input_followed_by_execution');
  h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].prompt, 'CONTINUE_EXISTING_WORK');
  assert.deepEqual(h.sent[0].overrides, {});
});

test('replayed turn changing its request after execution cannot swallow an independent rejected task', async t => {
  const original = turn('old-user-only');
  const retried = turn('new-execution', true);
  retried.items[0].content[0].text = 'Independent new instructions, not the original.';
  const h = setup(t, { turns: [retried, original], policy: 'replayStableUserOnly' });
  await h.tick(); h.advance(); await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.state().recoveryPlan.reason, 'multiple_unresolved_inputs');
  assert.equal(h.sent.length, 0);
});

test('old persisted multiple-input Review is repaired on next poll after installing new VSIX', async t => {
  const original = turn('first-quota-rejection');
  const replayed = turn('replayed-then-exhausted', true);
  const h = setup(t, { turns: [replayed, original], policy: 'replayStableUserOnly',
    armed: { interruptedTurnId: replayed.id } });
  const former = {
    version: 1, action: 'needs_review', reason: 'multiple_unresolved_inputs',
    candidate: undefined, sourceTurnId: replayed.id, fingerprint: 'previous-version-fingerprint',
    inputs: [], evidence: [], stale: false,
    stableSinceMs: NOW - 60000, observedAtMs: NOW - 30000,
  };
  await writeRecoverySlot(h.context.workspaceState, KEY, { ...h.state(), recoveryPlan: former });
  await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'continue');
  assert.equal(h.state().recoveryPlan.reason, 'replayed_input_followed_by_execution');
  await h.controller.showStatus();
  assert.ok(h.vscode.messages.some(message => message.message.includes('continue existing work')));
  h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].prompt, 'CONTINUE_EXISTING_WORK');
});


test("Remote G3 with a Codex attachment path in IDE open tabs replays exactly once as ordinary text", async t => {
  const source = turn('quota-g3');
  const text = [
    "# Context from my IDE setup:",
    "",
    "## Open tabs:",
    "- MAX_SCORE_REVIEW.md: doc/MAX_SCORE_REVIEW.md",
    "- Pasted text.txt: /home/test/.codex/attachments/0a3f824f-592f-4ac1-ba7b-b5d6fd8aadd3/Pasted text.txt",
    "",
    "## My request:",
    "授权G3",
    "",
  ].join("\n");
  source.items[0].content[0].text = text;
  const h = setup(t, { turns: [source], policy: 'replayStableUserOnly', available: false });
  await h.tick();
  assert.equal(h.state().recoveryPlan.reason, 'waiting_for_stable_full_history');
  assert.equal(h.state().recoveryPlan.attachmentIntegrity, undefined);
  h.advance(20_000); await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'replay_input');
  assert.equal(h.state().recoveryPlan.reason, 'opt_in_stable_user_only_history');
  h.setQuota(quota(true));
  h.advance(); await h.tick(); h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].prompt, text);
  assert.deepEqual(h.sent[0].overrides, {});
  h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
});


test('G4 context compaction reclassifies previous unknown-item Review and sends one default Continue', async t => {
  const source = turn('g4-executed-and-failed', true);
  source.items[0].content[0].text = '授权G4';
  source.items.push(
    { type: 'agentMessage', id: 'g4-ack', text: '已收到 G4 授权，继续核查。' },
    { type: 'contextCompaction', id: 'compaction-automatically' },
    { type: 'commandExecution', id: 'post-compaction', status: 'completed' },
  );
  const h = setup(t, { turns: [source], available: false });
  const prior = {
    version: 1, action: 'needs_review', reason: 'unknown_item_or_context_activity',
    sourceTurnId: source.id, candidate: undefined, inputs: [],
    fingerprint: 'old-missing-neutral-compaction-kind', evidence: [],
    stableSinceMs: NOW - 30_000, observedAtMs: NOW - 10_000,
    stale: false,
  };
  await writeRecoverySlot(h.context.workspaceState, KEY, { ...h.state(), recoveryPlan: prior });
  await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'continue');
  assert.equal(h.state().recoveryPlan.reason, 'recorded_execution_after_input');
  assert.equal(h.state().recoveryPlan.inputs.length, 1);
  await h.controller.showStatus();
  assert.ok(h.vscode.messages.some(m => m.message.includes('continue existing work')));

  // No send while the 5-hour quota is still blocked.
  assert.equal(h.sent.length, 0);
  h.setQuota(quota(true));
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 0);
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].threadId, THREAD);
  assert.equal(h.sent[0].prompt, 'CONTINUE_EXISTING_WORK');
  assert.deepEqual(h.sent[0].overrides, {});
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 1);
});

test('Windows second quota with clock.sleep reclassifies saved Review and sends Continue exactly once', async t => {
  const { recoveryFingerprint } = require('../dist/inputRecovery');
  const source = turn('second-quota-after-resume', true);
  source.items[0].content[0].text = 'CONTINUE_EXISTING_WORK';
  for (let i = 0; i < 7; i++) {
    source.items.push({ type: 'sleep', id: 'clock-' + i, durationMs: 500 });
    source.items.push({ type: 'commandExecution', id: 'step-' + i, status: 'completed' });
  }
  const h = setup(t, { turns: [source], available: false, policy: 'replayStableUserOnly' });
  const previous = {
    version: 1, action: 'needs_review', reason: 'unknown_item_or_context_activity',
    sourceTurnId: source.id, candidate: undefined, inputs: [], evidence: [],
    fingerprint: recoveryFingerprint({ turns: [source], complete: true }),
    stableSinceMs: NOW - 30_000, observedAtMs: NOW - 10_000, stale: false,
  };
  await writeRecoverySlot(h.context.workspaceState, KEY, { ...h.state(), recoveryPlan: previous });
  await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'continue');
  assert.equal(h.state().recoveryPlan.reason, 'recorded_execution_after_input');
  assert.equal(h.state().recoveryPlan.inputs.length, 1);
  assert.equal(h.sent.length, 0);

  h.setQuota(quota(true));
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 0);
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].threadId, THREAD);
  assert.equal(h.sent[0].prompt, 'CONTINUE_EXISTING_WORK');
  assert.deepEqual(h.sent[0].overrides, {});
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 1);
});

test('G4 with compaction but no real executed work remains held rather than replaying authorization', async t => {
  const source = turn('g4-only-compaction');
  source.items[0].content[0].text = '授权G4';
  source.items.push({ type: 'contextCompaction', id: 'compacted' });
  const h = setup(t, { turns: [source], policy: 'replayStableUserOnly' });
  await h.tick();
  assert.equal(h.state().recoveryPlan.reason, 'incomplete_activity_evidence');
  h.advance(90_000); await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.sent.length, 0);
});


test('Inspect reveals redacted question position and status without leaking question content', async t => {
  const source = turn('blocked-after-real-work', true);
  source.items.push({ type: 'agentMessage', id: 'question-in-history',
    status: 'completed', text: 'SECRET_AGENT_RESPONSE',
    questions: [{ id: 'Q4', title: 'SECRET_AUTHORIZATION_QUESTION' }] });
  source.items.push({ type: 'fileChange', id: 'after-question-work',
    status: 'completed', changes: [{ path: 'SECRET_FILE_PATH' }] });
  const h = setup(t, { turns: [source], available: false,
    policy: 'replayStableUserOnly' });
  await h.tick();
  assert.equal(h.state().recoveryPlan.reason, 'unanswered_question_or_approval');
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  await h.controller.inspectRecoveryInput();
  const report = JSON.parse(h.previews.at(-1).content);
  const signal = report.evidence[0].questionSignals[0];
  assert.equal(signal.itemType, 'agentMessage');
  assert.equal(signal.itemIndex, 2);
  assert.equal(signal.itemStatus, 'completed');
  assert.equal(signal.questionCount, 1);
  assert.equal(signal.unknown, 1);
  assert.equal(signal.pendingTool, false);
  assert.ok(signal.laterProgressItems > 0);
  assert.equal(report.persistedRecovery.reason, 'unanswered_question_or_approval');
  assert.equal(JSON.stringify(report).includes('SECRET_AUTHORIZATION_QUESTION'), false);
  assert.equal(JSON.stringify(report).includes('SECRET_AGENT_RESPONSE'), false);
  assert.equal(JSON.stringify(report).includes('SECRET_FILE_PATH'), false);
  assert.equal(h.sent.length, 0);
});

test('explicitly resolved historical question plus real work can recover without replay', async t => {
  const source = turn('resolved-question-and-work', true);
  source.items.push({ type: 'agentMessage', id: 'resolved',
    status: 'completed', text: 'Confirmed',
    questions: [{ id: 'Q4', answered: true }] });
  source.items.push({ type: 'commandExecution', id: 'after', status: 'completed' });
  const h = setup(t, { turns: [source], available: false });
  await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'continue');
  assert.equal(h.state().recoveryPlan.reason, 'recorded_execution_after_input');
  h.setQuota(quota(true));
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 0);
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].prompt, 'CONTINUE_EXISTING_WORK');
  assert.deepEqual(h.sent[0].overrides, {});
});


test('human can approve a Continue-only fallback for a progressed turn with unknown historical question', async t => {
  const source = turn('question-in-work', true);
  source.items[0].content[0].text = '# Files pasted by the user:\n\n' +
    '## "plan": /home/test/.codex/attachments/0a3f824f-592f-4ac1-ba7b-b5d6fd8aadd3/Pasted text.txt\n' +
    '\n## My request:\nAudit files only.\n';
  source.items.push({ type: 'agentMessage', id: 'question',
    status: 'completed', questions: [{ id: 'Q1' }] });
  source.items.push({ type: 'webSearch', id: 'work-after-question', status: 'completed' });
  const prior = turn('prior-completed');
  prior.status = 'completed';
  const h = setup(t, { turns: [source, prior], available: false });
  await h.tick();
  assert.equal(h.state().recoveryPlan.reason, 'unanswered_question_or_approval');
  assert.equal(h.sent.length, 0);

  let sawSafetyWarning = false;
  h.choose(choices => {
    assert.equal(choices.length, 1);
    assert.equal(choices[0], 'Continue existing work after quota recovery');
    sawSafetyWarning = true;
    return choices[0];
  });
  await h.controller.reviewRecoveryInput();
  assert.equal(sawSafetyWarning, true);
  assert.equal(h.state().recoveryPlan.action, 'continue');
  assert.equal(h.state().recoveryPlan.reason, 'user_confirmed_ambiguous_question_continue');
  assert.equal(h.state().recoveryPlan.approval.action, 'continue');
  assert.equal(h.sent.length, 0);

  h.advance(10_000); await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'continue');
  h.setQuota(quota(true));
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 0);
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].threadId, THREAD);
  assert.equal(h.sent[0].prompt, 'CONTINUE_EXISTING_WORK');
  assert.deepEqual(h.sent[0].overrides, {}); // No TXT is replayed.
  h.advance(10_000); await h.tick();
  assert.equal(h.sent.length, 1);
});

test('manual question Continue is denied when a new pending permission appears during Review', async t => {
  const source = turn('question-gated', true);
  source.items.push({ type: 'agentMessage', id: 'historical-question',
    questions: [{ id: 'Q' }] });
  const h = setup(t, { turns: [source], available: false });
  await h.tick();
  h.choose(choices => {
    source.items.push({ type: 'dynamicToolCall', id: 'new-approval',
      tool: 'request_permissions', status: 'inProgress' });
    h.setTurns([source]);
    return choices[0];
  });
  await h.controller.reviewRecoveryInput();
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.sent.length, 0);
});


test('Inspect Recovery Interactions only reads the pinned source turn and never mutates Armed state', async t => {
  const failedTurn = turn('saved-target-with-unknown-questions', true);
  failedTurn.items.push({ type: 'agentMessage', id: 'question-record', status: null,
    questions: [{ id: 'SECRET_Q_ID', title: 'SECRET_QUESTION_BODY',
      otherFields: { path: 'SECRET_PRIVATE_PATH' } }] });
  const newer = turn('manual-newer');
  newer.status = 'completed';
  const h = setup(t, { turns: [newer, failedTurn], available: false,
    armed: { interruptedTurnId: failedTurn.id, recoveryPlan: {
      version: 1, action: 'needs_review', reason: 'unanswered_question_or_approval',
      sourceTurnId: failedTurn.id, candidate: undefined, inputs: [],
      fingerprint: 'old-fingerprint', evidence: [],
      stableSinceMs: NOW, observedAtMs: NOW, stale: false,
    } } });
  const original = JSON.stringify(h.state());
  const updates = h.context.workspaceState.updates.length;
  await h.controller.inspectRecoveryInteractions();
  assert.equal(h.previews.length, 1);
  const report = JSON.parse(h.previews[0].content);
  assert.equal(report.requestedTurnId, failedTurn.id);
  assert.equal(report.source.status, 'found');
  assert.equal(report.trace.questions.length, 1);
  assert.equal(report.trace.questions[0].itemIndex, 2);
  assert.equal(report.trace.questions[0].unknown, 1);
  assert.equal(report.trace.conclusion, 'question_metadata_only_cannot_prove_interaction_resolved');
  assert.equal(report.note.includes('READ-ONLY'), true);
  for (const secret of ['SECRET_Q_ID', 'SECRET_QUESTION_BODY', 'SECRET_PRIVATE_PATH']) {
    assert.equal(h.previews[0].content.includes(secret), false);
  }
  assert.deepEqual(h.requests.map(x => x.method), ['thread/turns/list']);
  assert.deepEqual(h.requests[0].params,
    { threadId: THREAD, limit: 10, sortDirection: 'desc', itemsView: 'full' });
  assert.equal(JSON.stringify(h.state()), original);
  assert.equal(h.context.workspaceState.updates.length, updates);
  assert.equal(h.sent.length, 0);
  assert.equal(h.clients.length, 1);
  assert.equal(h.clients[0].isRunning, false);
});

test('Inspect Recovery Interactions fails safely without a saved source turn', async t => {
  const h = setup(t, { available: false });
  await writeRecoverySlot(h.context.workspaceState, KEY, undefined);
  const updates = h.context.workspaceState.updates.length;
  await h.controller.inspectRecoveryInteractions();
  assert.equal(h.previews.length, 0);
  assert.equal(h.sent.length, 0);
  assert.equal(h.requests.length, 0);
  assert.equal(h.context.workspaceState.updates.length, updates);
  assert.ok(h.vscode.messages.some(m =>
    m.message.includes('No saved recovery source turn')));
});

test('Inspect Recovery Interactions does not fall back to a different latest turn', async t => {
  const source = turn('different-latest');
  const h = setup(t, { turns: [source], armed: {
    interruptedTurnId: 'specific-older-source',
    recoveryPlan: { sourceTurnId: 'specific-older-source' },
  } });
  const prior = JSON.stringify(h.state());
  await h.controller.inspectRecoveryInteractions();
  const report = JSON.parse(h.previews.at(-1).content);
  assert.equal(report.requestedTurnId, 'specific-older-source');
  assert.equal(report.source.status, 'not_found');
  assert.equal(report.trace, undefined);
  assert.equal(JSON.stringify(h.state()), prior);
  assert.equal(h.sent.length, 0);
});


test('read-only interaction diagnosis can inspect a saved ambiguous historical source after Armed clears', async t => {
  const source = turn('past-ambiguous-turn', true);
  source.items.push({ type: 'agentMessage', questions: [{ requestId: 'SECRET_REQUEST_ID' }] });
  const h = setup(t, { turns: [source] });
  await writeRecoverySlot(h.context.workspaceState, KEY, undefined);
  await h.context.workspaceState.update('codexAutoResume.recoveryDecisionHistory', [{
    observedAtMs: NOW - 60000, threadId: THREAD, sourceTurnId: source.id,
    action: 'needs_review', reason: 'unanswered_question_or_approval',
    preservedInputs: 1, fingerprint: 'historical-fingerprint',
  }]);
  const before = h.context.workspaceState.updates.length;
  const previous = JSON.stringify(h.context.workspaceState.get(
    'codexAutoResume.recoveryDecisionHistory'));
  await h.controller.inspectRecoveryInteractions();
  const report = JSON.parse(h.previews.at(-1).content);
  assert.equal(report.targetOrigin, 'historical_saved_ambiguous_decision');
  assert.equal(report.requestedTurnId, source.id);
  assert.equal(report.source.status, 'found');
  assert.equal(report.trace.questions.length, 1);
  assert.equal(h.previews.at(-1).content.includes('SECRET_REQUEST_ID'), false);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].method, 'thread/turns/list');
  assert.equal(h.context.workspaceState.updates.length, before);
  assert.equal(JSON.stringify(h.context.workspaceState.get(
    'codexAutoResume.recoveryDecisionHistory')), previous);
  assert.equal(h.sent.length, 0);
});


test('Review offers exact late-answer replay when prior work happened before quota failure', async t => {
  const source = turn('late-answer');
  source.items.push(
    { type: 'fileChange', id: 'already-edited', status: 'completed', changes: [{ path: 'previous-edit' }] },
    { type: 'agentMessage', id: 'scope-q', text: 'Confirm historical range?', questions: [{ id: 'scope' }] },
    user('reply', '批准上述历史查询范围'),
  );
  const h = setup(t, { turns: [source], available: false });
  await h.tick();
  assert.equal(h.state().recoveryPlan.reason, 'multiple_unresolved_inputs');
  assert.equal(h.state().recoveryPlan.candidate, 'replay_input');
  assert.equal(h.sent.length, 0);
  h.choose(choices => {
    assert.deepEqual(choices, ['Replay latest saved answer only after quota recovery']);
    return choices[0];
  });
  await h.controller.reviewRecoveryInput();
  const saved = h.state().recoveryPlan;
  assert.equal(saved.action, 'replay_input');
  assert.equal(saved.reason, 'user_confirmed_latest_answer_replay');
  assert.deepEqual(saved.manualReplayInput, { turnId: source.id, messageId: 'reply' });
  assert.equal(saved.inputs.length, 2);
  assert.equal(h.sent.length, 0);
  h.setQuota(quota(true));
  h.advance(); await h.tick(); assert.equal(h.sent.length, 0);
  h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].prompt, '批准上述历史查询范围');
  assert.equal(h.sent[0].threadId, THREAD);
  assert.deepEqual(h.sent[0].overrides, {});
  h.advance(60000); await h.tick();
  assert.equal(h.sent.length, 1);
});

test('late-answer manual approval must be invalidated if a new permission arrives during Review', async t => {
  const source = turn('reply-guard');
  source.items.push({ type: 'commandExecution', status: 'completed' },
    { type: 'agentMessage', text: 'Confirm scope?' }, user('last-answer', 'Yes'));
  const h = setup(t, { turns: [source], available: false });
  await h.tick();
  h.choose(choices => {
    assert.deepEqual(choices, ['Replay latest saved answer only after quota recovery']);
    source.items.splice(-1, 0, { type: 'dynamicToolCall', tool: 'request_permissions', status: 'inProgress' });
    return choices[0];
  });
  await h.controller.reviewRecoveryInput();
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.sent.length, 0);
});


function structuredQuestionReply(messageId, callId, question, answer) {
  const tag = 'send_user_message_question_reply';
  return user(messageId, '<' + tag + '>\n' + JSON.stringify([
    { questionItemId: JSON.stringify(['request_user_input_async', callId, 0]), question, answer },
  ]) + '\n</' + tag + '>\n');
}

function multiQuestionTurn() {
  const t = turn('multi-question');
  t.items.push(
    { type: 'fileChange', status: 'completed', id: 'already-edited', changes: [{ path: 'already-edited' }] },
    { type: 'agentMessage', text: 'Please append the log line.', questions: [{ id: 'Q1' }] },
    { type: 'dynamicToolCall', id: 'call_first', tool: 'request_user_input_async', status: 'completed' },
    structuredQuestionReply('first-reply', 'call_first', 'Append diagnostic log to file?', 'Done'),
    { type: 'agentMessage', text: 'Log confirmed. Starting the next check.' },
    { type: 'commandExecution', status: 'completed', id: 'recorded-work' },
    { type: 'agentMessage', text: 'Confirm historic range?', questions: [{ id: 'Q2' }] },
    { type: 'dynamicToolCall', id: 'call_last', tool: 'request_user_input_async', status: 'inProgress' },
    structuredQuestionReply('last-reply', 'call_last',
      'Do you authorize the read-only query over the historical range?', '批准上述历史查询范围'),
    { type: 'sleep', durationMs: 500 },
  );
  return t;
}

test('Review shows human-only Continue for the third native question reply, and dispatches no raw envelope', async t => {
  const source = multiQuestionTurn();
  const h = setup(t, { turns: [source], available: false, policy: 'replayStableUserOnly' });
  await h.tick();
  assert.equal(h.state().recoveryPlan.reason, 'multiple_unresolved_inputs');
  assert.equal(h.state().recoveryPlan.inputs.length, 3);
  assert.equal(h.state().recoveryPlan.manualReplyKind, 'structured_question_reply');
  let dialogShown = false;
  h.choose((choices) => {
    dialogShown = true;
    assert.deepEqual(choices, ['Continue using last saved question answer after quota recovery']);
    return choices[0];
  });
  await h.controller.reviewRecoveryInput();
  assert.equal(dialogShown, true);
  const saved = h.state().recoveryPlan;
  assert.equal(saved.action, 'replay_input');
  assert.equal(saved.reason, 'user_confirmed_last_structured_answer_continue');
  assert.deepEqual(saved.manualReplayInput, { turnId: source.id, messageId: 'last-reply' });
  assert.equal(h.sent.length, 0);

  h.setQuota(quota(true));
  h.advance(); await h.tick();
  assert.equal(h.sent.length, 0);
  h.advance(); await h.tick();
  assert.equal(h.sent.length, 1);
  const { prompt, threadId, overrides } = h.sent[0];
  assert.equal(threadId, THREAD);
  assert.match(prompt, /批准上述历史查询范围/);
  assert.match(prompt, /Do you authorize the read-only query/);
  assert.equal(prompt.includes('<send_user_message_question_reply>'), false);
  assert.equal(prompt.includes('Append diagnostic log to file'), false);
  assert.equal(prompt.includes('Full original prompt'), false);
  assert.deepEqual(overrides, {});
  h.advance(60000); await h.tick();
  assert.equal(h.sent.length, 1);
});

test('Review does not approve a third native answer if a new permission appears while the modal is open', async t => {
  const source = multiQuestionTurn();
  const h = setup(t, { turns: [source], available: false });
  await h.tick();
  h.choose(choices => {
    assert.deepEqual(choices, ['Continue using last saved question answer after quota recovery']);
    source.items.splice(-2, 0,
      { type: 'dynamicToolCall', tool: 'request_approval', status: 'inProgress', id: 'new-approval' });
    return choices[0];
  });
  await h.controller.reviewRecoveryInput();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
});

test('manual final question answer is fingerprint-bound across reload and duplicate sends remain fenced', async t => {
  const source = multiQuestionTurn();
  const h = setup(t, { turns: [source], available: false });
  await h.tick();
  h.choose(choices => choices[0]);
  await h.controller.reviewRecoveryInput();
  const approved = JSON.parse(JSON.stringify(h.state()));
  h.dispose();
  const next = setup(t, { turns: [source], available: false, armed: approved });
  await next.tick();
  assert.equal(next.state().recoveryPlan.action, 'replay_input');
  assert.equal(next.state().recoveryPlan.manualReplyKind, 'structured_question_reply');
  assert.equal(next.sent.length, 0);
  next.setQuota(quota(true));
  next.advance(); await next.tick();
  next.advance(); await next.tick();
  assert.equal(next.sent.length, 1);
  next.advance(60000); await next.tick();
  assert.equal(next.sent.length, 1);
});


test('unsupported multiple native replies show an explanation and safe read-only Inspect choice', async t => {
  const source = multiQuestionTurn();
  source.items.splice(-2, 0, { type: 'dynamicToolCall', id: 'unrelated-permission',
    tool: 'request_permissions', status: 'inProgress' });
  const h = setup(t, { turns: [source], available: false });
  await h.tick();
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
  assert.equal(h.state().recoveryPlan.candidate, undefined);
  let shown = false;
  h.choose(choices => {
    shown = true;
    assert.deepEqual(choices, ['Inspect question/approval evidence (read-only)']);
    return undefined;
  });
  await h.controller.reviewRecoveryInput();
  assert.equal(shown, true);
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().recoveryPlan.action, 'needs_review');
});
