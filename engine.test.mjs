import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createEngine } from './engine.mjs';

const sample = {
  title: 'Prepare a plan', brief: 'Evaluate the prototype.', mode: 'live',
  builder: 'Agent A', reviewer: 'Agent B', approval: false,
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-engine-'));
  const engines = [];
  t.after(() => {
    for (const engine of engines) engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    open(runStep, onChange) {
      const engine = createEngine({ dataDir: dir, runStep, onChange });
      engines.push(engine);
      return engine;
    },
  };
}

async function until(check) {
  for (let i = 0; i < 300; i++) {
    const result = check();
    if (result) return result;
    await delay(5);
  }
  assert.fail('Timed out waiting for the transition.');
}

function atStatus(engine, id, status) {
  return until(() => engine.list().find(x => x.id === id && x.status === status));
}

function success({ stage }) {
  return stage === 'build' ? { text: 'Ready for review.' } : { text: 'Looks good.', verdict: 'pass' };
}

test('persists each stage before invoking it, delivers feedback, completes without approval', async t => {
  const f = fixture(t);
  const received = [];
  const notifications = [];
  const engine = f.open(({ job, stage }) => {
    const persisted = JSON.parse(readFileSync(join(f.dir, 'jobs', job.id + '.json'), 'utf8'));
    assert.deepEqual(job, persisted);
    received.push(stage);
    if (stage === 'build') {
      if (job.revision === 1) assert.ok(job.events.some(e => e.type === 'review_revise' && e.text === 'Clarify step two.'));
      return { text: 'Deliverable ' + job.revision };
    }
    return job.revision === 0 ? { text: 'Clarify step two.', verdict: 'revise' } : success({ stage });
  }, job => notifications.push(job));
  const created = engine.create(sample);
  created.events[0].text = 'outside mutation';
  const finished = await atStatus(engine, created.id, 'completed');
  assert.deepEqual(received, ['build', 'review', 'build', 'review']);
  assert.equal(finished.revision, 1);
  assert.equal(finished.events[0].text, sample.brief);
  assert.equal(notifications.at(-1).status, 'completed');
  assert.equal(new Set(finished.events.map(e => e.id)).size, finished.events.length);
  assert.throws(() => engine.retry(created.id), { status: 409 });
});

test('manual approval survives restart, decisions are single use, list is newest first', async t => {
  const f = fixture(t);
  const first = f.open(success);
  const a = first.create({ ...sample, approval: true });
  const b = first.create({ ...sample, approval: true });
  await Promise.all([a, b].map(j => atStatus(first, j.id, 'awaiting_approval')));
  assert.deepEqual(first.list().map(j => j.id), [b.id, a.id]);
  first.close();
  let calls = 0;
  const restored = f.open(() => { calls++; });
  assert.equal(restored.decide(a.id, { action: 'approve' }).status, 'completed');
  assert.equal(restored.decide(b.id, { action: 'reject' }).status, 'rejected');
  assert.throws(() => restored.decide(a.id, { action: 'reject' }), { statusCode: 409 });
  assert.throws(() => restored.decide(a.id, null), { statusCode: 400 });
  assert.equal(calls, 0);
});

test('handoff approval persists across restarts and covers later revisions', async t => {
  const f = fixture(t);
  const calls = [];
  const worker = ({ job, stage }) => {
    calls.push(stage);
    if (stage === 'review') {
      assert.equal(job.handoffApproved, true);
      if (job.revision === 0) return { text: 'Add one example.', verdict: 'revise' };
    }
    return success({ stage });
  };
  const first = f.open(worker);
  const job = first.create({ ...sample, approval: true, approvalAt: 'handoff' });
  const held = await atStatus(first, job.id, 'awaiting_approval');
  assert.equal(held.events.at(-2).type, 'build_result');
  assert.equal(held.nextStage, 'review');
  assert.deepEqual(calls, ['build']);
  first.close();
  const next = f.open(worker);
  assert.equal(next.list()[0].status, 'awaiting_approval');
  assert.equal(next.decide(job.id, { action: 'approve' }).status, 'queued');
  assert.throws(() => next.decide(job.id, { action: 'approve' }), { statusCode: 409 });
  const finished = await atStatus(next, job.id, 'completed');
  assert.equal(finished.events.filter(e => e.type === 'approval_requested').length, 1);
  assert.equal(finished.events.filter(e => e.type === 'handoff_approved').length, 1);
  assert.deepEqual(calls, ['build', 'review', 'build', 'review']);
});

test('rejection before handoff prevents review and remains terminal after restart', async t => {
  const f = fixture(t);
  const calls = [];
  const worker = ({ stage }) => { calls.push(stage); return success({ stage }); };
  const engine = f.open(worker);
  assert.throws(() => engine.create({ ...sample, approvalAt: 'unknown' }), { statusCode: 400 });
  const job = engine.create({ ...sample, approval: true, approvalAt: 'handoff' });
  await atStatus(engine, job.id, 'awaiting_approval');
  assert.equal(engine.decide(job.id, { action: 'reject' }).status, 'rejected');
  engine.close();
  const next = f.open(worker);
  assert.throws(() => next.retry(job.id), { statusCode: 409 });
  assert.equal(next.list()[0].status, 'rejected');
  assert.deepEqual(calls, ['build']);
});

test('invalid reviewer output is durable and its explicit retry preserves the build', async t => {
  const f = fixture(t);
  const calls = [];
  const first = f.open(({ stage }) => {
    calls.push(stage);
    return stage === 'build' ? success({ stage }) : { text: 'Missing verdict.' };
  });
  const job = first.create(sample);
  const failed = await atStatus(first, job.id, 'failed');
  assert.match(failed.events.at(-1).text, /verdict/);
  first.close();
  const second = f.open(({ stage }) => { calls.push(stage); return success({ stage }); });
  assert.equal(second.list()[0].status, 'failed');
  assert.equal(second.retry(job.id).status, 'queued');
  assert.throws(() => second.retry(job.id), { status: 409 });
  await atStatus(second, job.id, 'completed');
  assert.deepEqual(calls, ['build', 'review', 'review']);
});

test('maximum revisions is two, with the final review reason retained', async t => {
  const f = fixture(t);
  let builds = 0;
  const engine = f.open(({ stage }) => stage === 'build'
    ? { text: 'Attempt ' + ++builds } : { text: 'More work.', verdict: 'revise' });
  const job = engine.create(sample);
  const failed = await atStatus(engine, job.id, 'failed');
  assert.equal(builds, 3);
  assert.equal(failed.revision, 2);
  assert.equal(failed.events.at(-2).text, 'More work.');
});

test('zero revisions allows exactly one build and one review on a live run', async t => {
  const f = fixture(t);
  const calls = [];
  const engine = f.open(({ stage }) => {
    calls.push(stage);
    return stage === 'build' ? { text: 'Initial result.' } : { text: 'Incomplete.', verdict: 'revise' };
  });
  for (const invalid of [null, -1, 3, 1.5, '0']) {
    assert.throws(() => engine.create({ ...sample, maxRevisions: invalid }), { status: 400 });
  }
  const job = engine.create({ ...sample, maxRevisions: 0 });
  const failed = await atStatus(engine, job.id, 'failed');
  assert.deepEqual(calls, ['build', 'review']);
  assert.equal(failed.maxRevisions, 0);
  assert.equal(failed.revision, 0);
  assert.equal(failed.nextStage, null);
  assert.equal(failed.failureReason, 'revision_limit');
  assert.throws(() => engine.retry(job.id), {status:409});
  engine.close();
  // Older files recorded the review stage without an explicit terminal reason.
  const legacy = {...failed, nextStage:'review'};
  delete legacy.failureReason;
  writeFileSync(join(f.dir, 'jobs', job.id + '.json'), JSON.stringify(legacy));
  const reopened = f.open(success);
  assert.equal(reopened.get(job.id).failureReason, 'revision_limit');
  assert.throws(() => reopened.retry(job.id), {status:409});
});

test('code dispatch identity includes the selected model and seat and allows review of a manually edited worktree', async t => {
  const f = fixture(t);
  let reviews = 0;
  const engine = f.open(({stage}) => stage === 'build' ? {text:'Draft'} :
    {text:'Review', verdict: ++reviews === 1 ? 'revise' : 'pass'});
  const spec = {...sample, requestId:'3acab257-ae42-4f86-a73c-228da6630d2b', maxRevisions:0};
  const work = {project:'project', card:'card', model:'a', seat:'one'};
  const job = engine.create(spec,work);
  assert.equal(engine.create(spec,{...work}).id, job.id);
  for (const conflict of [{model:'b'},{seat:'two'}]) {
    assert.throws(() => engine.create(spec,{...work,...conflict}), {status:409});
  }
  const failed = await atStatus(engine, job.id, 'failed');
  assert.equal(failed.nextStage, 'review');
  engine.retry(job.id);
  await atStatus(engine, job.id, 'completed');
});

test('explicit UUID deduplicates create across restart and rejects conflicting reuse', async t => {
  const f = fixture(t);
  let calls = 0;
  const worker = task => { calls++; return success(task); };
  const first = f.open(worker);
  const input = { ...sample, requestId: 'a982531f-2b13-4b7b-81e2-c0b12d5dddef' };
  const created = first.create(input);
  assert.equal(first.create({ ...input, requestId: input.requestId.toUpperCase() }).id, created.id);
  assert.throws(() => first.create({ ...input, mode: 'demo' }), { status: 409 });
  await atStatus(first, created.id, 'completed');
  first.close();
  const restored = f.open(worker);
  assert.equal(restored.create(input).status, 'completed');
  assert.equal(restored.list().length, 1);
  assert.equal(calls, 2);
  assert.throws(() => restored.create({ ...input, approvalAt: 'handoff' }), { status: 409 });
  assert.throws(() => restored.create({ ...input, requestId: 'invalid' }), { status: 400 });
  assert.notEqual(restored.create(sample).id, restored.create(sample).id);
});

test('caps simultaneous jobs, serializes stages, and aborts pending work on close', async t => {
  const f = fixture(t);
  const busy = new Set();
  const signals = [];
  const complete = [];
  let peak = 0;
  const engine = f.open(async ({ stage, job, signal }) => {
    assert.ok(!busy.has(job.id));
    busy.add(job.id);
    signals.push(signal);
    peak = Math.max(peak, busy.size);
    await new Promise(resolve => complete.push(resolve));
    busy.delete(job.id);
    return success({ stage });
  });
  const ids = Array.from({ length: 4 }, () => engine.create(sample).id);
  await until(() => complete.length === 2);
  assert.equal(engine.list().filter(j => j.status === 'queued').length, 2);
  complete.shift()();
  await until(() => engine.list().some(j => j.status === 'reviewing'));
  assert.equal(peak, 2);
  engine.close();
  assert.ok(signals.every(signal => signal.aborted));
  for (const resolve of complete) resolve();
  await delay(5);
  assert.ok(engine.list().every(job => job.status === 'interrupted'));
  assert.throws(() => engine.create(sample), { status: 503 });
  const later = f.open(success);
  later.retry(ids[0]);
  await atStatus(later, ids[0], 'completed');
  assert.equal(later.list().filter(j => j.status === 'interrupted').length, 3);
});

test('crashed live work remains interrupted until an operator retries', async t => {
  const f = fixture(t);
  const url = new URL('./engine.mjs', import.meta.url).href;
  const code = `import {createEngine} from ${JSON.stringify(url)};
    const e = createEngine({dataDir:process.argv[1],runStep:()=>process.exit(20)});
    e.create(${JSON.stringify(sample)});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, f.dir], { stdio: 'ignore' });
  const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(exit, 20);
  const calls = [];
  const restored = f.open(({ stage }) => { calls.push(stage); return success({ stage }); });
  const interrupted = restored.list()[0];
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.events.at(-2).type, 'build_started');
  assert.throws(() => f.open(success), { status: 409 });
  await delay(10);
  assert.deepEqual(calls, []);
  restored.retry(interrupted.id);
  await atStatus(restored, interrupted.id, 'completed');
  assert.deepEqual(calls, ['build', 'review']);
});
