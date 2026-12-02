import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {launch} from './server.mjs';
import {importReview} from './import-review.mjs';
import {reviewFromClaudeReceipt} from './external-review.mjs';
import {handoffHistory} from './public/handoff-log.mjs';

const commit = 'ab'.repeat(20);
const receipt = {
  type:'result', subtype:'success', is_error:false, uuid:'8f7896e4-b710-4199-b82c-fb362936b650',
  session_id:'local-session-only', total_cost_usd:3.5, modelUsage:{'claude-fable-5-2':{inputTokens:173}},
  result:'建议让缺失的审核者在预览中可见。\n见 public/app.js。'
};
const meta = {title:'独立项目审核', commit};
const args = ['-', '--title', meta.title, '--commit', commit];
const input = () => Readable.from([JSON.stringify(receipt)]);

test('CLI previews only the selected receipt fields offline, then sends the same projection on save', async () => {
  const preview = await importReview(args, {stdin:input(), fetchImpl:() => assert.fail('offline preview')});
  assert.deepEqual(Object.keys(preview.review).sort(), ['sourceKey','title','commit','model','report'].sort());
  assert.equal(preview.review.model, 'claude-fable-5-2');
  assert.equal(preview.review.report, receipt.result);
  assert.match(preview.review.sourceKey, /^[a-f0-9]{64}$/);
  const saved = await importReview([...args, '--save'], {stdin:input(), port:4321, async fetchImpl(url, init) {
    assert.equal(url, 'http://127.0.0.1:4321/api/reviews/import');
    assert.equal(init.headers['X-Relay-Action'], '1');
    assert.deepEqual(JSON.parse(init.body), preview.review);
    return Response.json({job:{id:'fixture',status:'recorded',seat:'system'}});
  }});
  assert.equal(saved.recipient,'system');
  assert.equal(saved.url, 'http://127.0.0.1:4321/workbench#collaboration/fixture');
});

test('rejects failed, ambiguous, incomplete and oversized external receipts', () => {
  for (const change of [{is_error:true}, {subtype:'error'}, {uuid:'bad'}, {result:' '},
    {type:'system'}, {modelUsage:{}}, {modelUsage:{'claude-x':{}, 'claude-y':{}}},
    {modelUsage:{'some-alias':{}}}, {result:'汉'.repeat(30_000)}]) {
    assert.throws(() => reviewFromClaudeReceipt({...receipt, ...change}, meta));
  }
  assert.throws(() => reviewFromClaudeReceipt(receipt, {...meta, commit:'main'}));
  assert.throws(() => reviewFromClaudeReceipt(receipt, {...meta, commit:'ab'.repeat(21)}));
});

test('imports remain terminal, deduplicate across concurrent requests and restarts, and reject conflicts', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(),'hefu-external-'));
  const adapters = {agents:[], runStep:() => assert.fail('must not schedule external review')};
  const start = () => launch({port:0, dataDir, adapters, liveEnabled:false});
  let app = await start();
  t.after(async () => {await app.close(); await rm(dataDir,{recursive:true,force:true});});
  const post = (route, body, extra={}) => fetch(app.url + route, {method:'POST',
    headers:{'content-type':'application/json', 'X-Relay-Action':'1', ...extra}, body:JSON.stringify(body)});
  const spec = reviewFromClaudeReceipt(receipt, meta);
  const route = '/api/reviews/import';
  assert.equal((await post(route, spec, {origin:'https://example.invalid'})).status, 403);
  assert.equal((await post(route, spec, {'X-Relay-Action':''})).status, 403);
  assert.equal((await post(route, {...spec, session_id:receipt.session_id})).status, 400);
  for (const recipient of [null, 17, '', 'grok/bot', 'a'.repeat(49)]) {
    assert.equal((await post(route, {...spec, recipient})).status, 400);
  }
  const [first, other] = await Promise.all([post(route,spec),post(route,spec)]);
  assert.equal(first.status,200);
  assert.equal(other.status,200);
  const {job} = await first.json();
  assert.deepEqual((await other.json()).job, job);
  assert.equal(job.kind,'external_review');
  assert.equal(job.status,'recorded');
  assert.equal(job.nextStage,null);
  assert.equal(job.builder,undefined);
  assert.deepEqual(job.externalReview,{sourceKey:spec.sourceKey,model:spec.model,commit,recipient:'system'});
  assert.deepEqual(job.events.map(e => [e.type,e.from,e.to,e.text]), [
    ['external_review_recorded','claude','system',receipt.result]
  ]);
  const history=handoffHistory(job,'system',false);
  assert.equal(history.entries.length,1);
  assert.equal(history.entries[0].kind,'review');
  for(const part of [{recipient:'codex-chat'}, {model:'claude-fixture'}, {report:'另一份结果'}, {commit:'99'.repeat(20)}]) {
    assert.equal((await post(route, {...spec, ...part})).status,409);
  }
  assert.equal((await post('/api/jobs/' + job.id + '/retry', {})).status,409);
  assert.equal((await post('/api/jobs/' + job.id + '/decision', {action:'approve'})).status,409);
  await app.close();
  app = await start();
  assert.deepEqual((await (await post(route,spec)).json()).job,job);
  assert.deepEqual((await (await fetch(app.url + '/api/state')).json()).jobs, [job]);
  const secondSpec = reviewFromClaudeReceipt({...receipt, uuid:'22222222-3333-4444-8888-999999999999'}, {...meta,recipient:'grokbot'});
  const assigned = (await (await post(route, secondSpec)).json()).job;
  assert.equal(assigned.seat, 'grokbot');
  assert.equal(handoffHistory(assigned,'grokbot',false).entries[0].to, 'grokbot');
  assert.equal((await post(route, {...secondSpec,recipient:'codex-chat'})).status, 409);
  const withoutRecipient = {...secondSpec};
  delete withoutRecipient.recipient;
  assert.equal((await post(route, withoutRecipient)).status, 409);
  // Simulate a receipt recorded by the previous version, including its original job and event IDs.
  await app.close();
  const legacy = structuredClone(job);
  legacy.seat = legacy.events[0].to = 'codex-chat';
  delete legacy.externalReview.recipient;
  await writeFile(path.join(dataDir,'jobs',job.id+'.json'),JSON.stringify(legacy));
  app = await start();
  assert.deepEqual((await (await post(route,spec)).json()).job,legacy);
  assert.deepEqual((await (await post(route,{...spec,recipient:'codex-chat'})).json()).job,legacy);
  assert.equal((await post(route,{...spec,recipient:'grokbot'})).status,409);
  assert.deepEqual((await (await post(route,secondSpec)).json()).job,assigned);
});


test('receipt files accept a UTF-8 BOM and reject damaged UTF-8 before saving', async () => {
  const prefixed = Buffer.from('\ufeff'+JSON.stringify(receipt));
  const preview = await importReview([...args,'--recipient','codex-chat'], {stdin:Readable.from([prefixed])});
  assert.equal(preview.review.report,receipt.result);
  assert.equal(preview.review.recipient,'codex-chat');
  const damaged = Buffer.from(JSON.stringify({...receipt,result:'A#Z'}));
  damaged[damaged.indexOf('A#Z') + 1] = 0xff;
  await assert.rejects(importReview([...args,'--save'], {
    stdin:Readable.from([damaged]),fetchImpl:()=>assert.fail('damaged receipt posted')
  }), /UTF-8/);
});
