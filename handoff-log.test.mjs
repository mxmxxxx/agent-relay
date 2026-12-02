import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createEngine} from './engine.mjs';
import {eventBody, eventLabel, handoffHistory} from './public/handoff-log.mjs';

test('keeps the actual recipients across approval, revision and resubmission', {timeout: 5_000}, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'relay-handoff-'));
  const gate = Promise.withResolvers();
  const done = Promise.withResolvers();
  const engine = createEngine({
    dataDir,
    runStep({stage, job}) {
      if (stage === 'build') return {text: job.revision ? 'Revised draft' : 'First draft\n\n  preserve indentation'};
      return job.revision ? {verdict: 'pass', text: 'Reviewed the revision.'} : {verdict: 'revise', text: 'Clarify the second step.'};
    },
    onChange(job) {
      if (job.status === 'awaiting_approval') gate.resolve(job);
      if (job.status === 'completed') done.resolve(job);
    }
  });
  t.after(() => { engine.close(); rmSync(dataDir, {recursive: true, force: true}); });
  const job = engine.create({title: 'Draft an example', brief: 'Keep the example short.', mode: 'demo',
    seat: 'dispatcher', builder: 'writer', reviewer: 'critic', approval: true, approvalAt: 'handoff'});
  const pending = await gate.promise;
  assert.deepEqual(handoffHistory(pending, 'critic'), {entries: [], hiddenCount: 0});
  assert.deepEqual(handoffHistory(pending, 'writer', false).entries.map(e => [e.kind, e.from, e.to]), [
    ['brief', 'dispatcher', 'writer'], ['draft', 'writer', 'human']
  ]);
  engine.decide(job.id, {action: 'approve'});
  const finished = await done.promise;
  const full = handoffHistory(finished);
  assert.deepEqual(full.entries.map(e => e.text), finished.events.map(e => e.text));
  assert.equal(full.hiddenCount, 0);
  const messages = handoffHistory(finished, null, false);
  assert.deepEqual(messages.entries.map(e => [e.type, e.from, e.to, e.text]), [
    ['created', 'dispatcher', 'writer', 'Keep the example short.'],
    ['build_result', 'writer', 'human', 'First draft\n\n  preserve indentation'],
    ['review_revise', 'critic', 'writer', 'Clarify the second step.'],
    ['build_result', 'writer', 'critic', 'Revised draft'],
    ['review_passed', 'critic', 'system', 'Reviewed the revision.']
  ]);
  assert.equal(messages.entries.length + messages.hiddenCount, full.entries.length);
  assert.deepEqual(handoffHistory(finished, 'critic', false).entries.map(e => e.type), ['review_revise', 'build_result', 'review_passed']);
  assert.deepEqual(handoffHistory(finished, '', false), messages);
});

test('sorts valid times stably and retains legacy records without assigning missing senders or times', () => {
  const events = [
    {id: 'old', at: '2026-12-02T09:10:00Z', type: 'handoff', text: 'later'},
    {id: 'old', at: '2026-12-02T09:00:00Z', type: 'draft', text: '<draft>\r\n  a\r\n'},
    {at: '2026-12-02T09:00:00Z', type: 'pass', text: 'same timestamp'},
    {at: 'invalid', type: 'v0-event', text: {note: 'legacy'}}, 'A legacy string', null, {}, ''
  ];
  const before = structuredClone(events);
  const {entries} = handoffHistory({events});
  assert.deepEqual(entries.map(e => e.text), ['<draft>\r\n  a\r\n', 'same timestamp', 'later', '{\n  "note": "legacy"\n}', 'A legacy string']);
  assert.deepEqual(entries.map(e => e.kind), ['draft', 'review', 'status', 'status', 'status']);
  assert.equal(new Set(entries.map(e => e.key)).size, entries.length);
  assert.equal(entries[3].label, 'v0-event');
  assert.ok(Number.isNaN(entries[3].timestamp));
  assert.equal(entries[0].from, undefined);
  assert.deepEqual(events, before);
});

test('preserves system notes and empty verdicts without substituting reviewer speech', () => {
  const job = {builder: 'writer', reviewer: 'critic', brief: 'Not an event', events: [
    {type: 'review_started', from: 'system', to: 'critic', text: 'Review started.'},
    {type: 'review_passed', from: 'system', to: 'critic', text: 'System summary'},
    {type: 'review_passed', from: 'critic', to: 'system'},
    {type: 'failed', from: 'system', to: 'human', text: 'Worker returned no review.'}
  ]};
  assert.deepEqual(handoffHistory(job, 'critic', false), {entries: [], hiddenCount: 3});
  assert.deepEqual(handoffHistory(job, 'critic').entries.map(e => [e.kind, e.text]), [
    ['status', 'Review started.'], ['status', 'System summary'], ['review', '']
  ]);
  assert.equal(handoffHistory(job, 'writer').entries.length, 0);
  assert.deepEqual(handoffHistory({brief: 'Old brief', events: null}), {entries: [], hiddenCount: 0});
});

test('both views translate only recognized scheduler text while preserving supplier output, notes and raw history', () => {
  const review = {type:'review_started', from:'system', to:'claude', text:'Review started.'};
  assert.equal(eventBody(review),'复审已开始。');
  for (const change of [{type:'created'}, {from:'claude'}, {text:'Review started. Extra'}, {text:'Review started.\n'}]) {
    const item = {...review, ...change};
    assert.equal(eventBody(item), item.text);
  }
  const failure = {type:'failed', from:'system', text:'Review requested changes. Revision limit reached (2).'};
  assert.match(eventBody(failure), /返工上限（2 次）/);
  assert.equal(eventBody({...failure,text:'Unknown vendor failure'}),'Unknown vendor failure');
  assert.equal(eventBody({...failure,text:failure.text+'\n'}),failure.text+'\n');
  const history = handoffHistory({events:[review]});
  assert.equal(history.entries[0].text,review.text);
  assert.equal(eventBody(history.entries[0]),eventBody(review));
  assert.equal(history.entries[0].label,eventLabel(review.type));
  assert.equal(eventLabel('unrecognized_event'),'unrecognized_event');
});

test('direct review shows the submitted original and the reviewer reply with their real endpoints', () => {
  const job = {seat:'codex-chat',reviewer:'claude',directReview:{verdict:'revise'},
    events:[
      {type:'created',from:'codex-chat',to:'claude',text:'审核原稿'},
      {type:'review_started',from:'system',to:'claude',text:'Review started.'},
      {type:'review_revise',from:'claude',to:'codex-chat',text:'Risk in the proposed approach.'}
    ]};
  const {entries} = handoffHistory(job,'codex-chat',false);
  assert.deepEqual(entries.map(e => [e.from,e.to,e.kind,e.text]), [
    ['codex-chat','claude','brief','审核原稿'],
    ['claude','codex-chat','review','Risk in the proposed approach.']
  ]);
});
