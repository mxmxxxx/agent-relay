import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listCodexModels, runDesktopCodex } from './desktop-codex.mjs';

const threadId = '00000000-0000-4000-a000-000000000123';
const model = 'fixture-coding-model';

function setup(t, handlers = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'desktop-codex-test-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const worktree = path.join(root, 'worktree');
  const admin = path.join(root, 'repository', '.git', 'worktrees', 'worktree');
  mkdirSync(worktree);
  mkdirSync(admin, {recursive: true});
  writeFileSync(path.join(worktree, '.git'), 'gitdir: ' + admin + '\n');
  writeFileSync(path.join(admin, 'gitdir'), path.join(worktree, '.git') + '\n');
  const calls = [];
  const rpc = {
    events: new EventEmitter(), closed: false,
    close() { this.closed = true; },
    async request(method, params) {
      calls.push({method, params});
      if (handlers[method]) return handlers[method](params, this);
      if (method === 'model/list') return { data: [{model, hidden: false}], nextCursor: null };
      if (method === 'thread/read') return { thread: {id: threadId, cwd: worktree, status:{type:'idle'}} };
      if (['thread/start','thread/resume'].includes(method)) return {
        thread: {id: threadId, ephemeral:false}, cwd: worktree, approvalPolicy:'never',
        sandbox: {type:'workspaceWrite', networkAccess:false}, model,
      };
      if (method === 'turn/start') {
        const notify = (method, fields) => this.events.emit('notice', method, {threadId, ...fields});
        notify('item/completed', {turnId:'turn-a', item:{ type:'agentMessage', text:'Drafting changes', phase:'commentary' }});
        notify('item/completed', {turnId:'turn-a', item:{ type:'agentMessage', text:'Implemented and verified.', phase:'final_answer' }});
        notify('turn/completed', {turn:{id:'foreign-turn',status:'completed',items:[{type:'agentMessage',text:'Wrong turn.'}]}});
        notify('turn/completed', {turn:{id:'turn-a', status:'completed', items:[]}});
        return {turn:{id:'turn-a'}};
      }
      if (method === 'thread/name/set' || method === 'turn/interrupt') return {};
      assert.fail('Unexpected RPC method ' + method);
    },
  };
  return {worktree, calls, rpc, options:{worktree, model, title:'A test task', prompt:'Add a unit test.', connect:async () => rpc}};
}

test('account catalog is paginated, deduplicated and filtered to available visible models', async t => {
  const f = setup(t, {'model/list': ({cursor}) => cursor
    ? {data:[{model:'second',hidden:false},{model,hidden:false}], nextCursor:null}
    : {data:[{model,hidden:false},{model:'hidden-one',hidden:true},{model:'--arg',hidden:false}], nextCursor:'next'}});
  assert.deepEqual(await listCodexModels(f.options), [model, 'second']);
  assert.deepEqual(f.calls.map(c => c.params.cursor), [undefined, 'next']);
  assert.ok(f.rpc.closed);
});

test('first persistent native chat saves the real ID before any turn and returns the final answer', async t => {
  const f = setup(t);
  const answer = await runDesktopCodex({...f.options, onThread: async id => {
    assert.equal(id, threadId);
    assert.deepEqual(f.calls.map(c => c.method), ['model/list','thread/start']);
  }});
  assert.deepEqual(answer, {text:'Implemented and verified.', threadId});
  const start = f.calls.find(c => c.method === 'thread/start').params;
  assert.equal(start.cwd, f.worktree);
  assert.equal(start.model, model);
  assert.equal(start.ephemeral, false);
  assert.equal(start.sandbox, 'workspace-write');
  assert.equal(start.approvalPolicy, 'never');
  assert.equal(start.threadSource, undefined);
  const turn = f.calls.find(c => c.method === 'turn/start').params;
  assert.equal(turn.threadId, threadId);
  assert.equal(turn.sandboxPolicy.networkAccess, false);
  assert.deepEqual(turn.sandboxPolicy.writableRoots, [f.worktree]);
  assert.deepEqual(turn.input.map(i => i.text), [f.options.prompt]);
  assert.equal(f.calls.at(-1).method, 'thread/name/set');
  assert.ok(f.rpc.closed);
});

test('continuation resumes the exact saved conversation and checks the same worktree', async t => {
  const f = setup(t);
  assert.equal((await runDesktopCodex({...f.options, threadId})).threadId, threadId);
  assert.deepEqual(f.calls.map(c => c.method), ['model/list','thread/read','thread/resume','turn/start']);
  for (const call of f.calls.slice(1)) assert.equal(call.params.threadId, threadId);
});

test('invalid model, ambiguous running turn, or another worktree never starts new work', async t => {
  const f = setup(t);
  await assert.rejects(runDesktopCodex({...f.options, model:'--override'}), /模型名/);
  await assert.rejects(runDesktopCodex({...f.options, threadId:'wrong'}), /会话 ID/);
  await assert.rejects(runDesktopCodex({...f.options, model:'absent'}), /模型目录/);
  assert.deepEqual(f.calls.map(c => c.method), ['model/list']);
  for (const where of ['foreign','active']) {
    const g = setup(t, {'thread/read':() => ({thread:{
      id:threadId, cwd:where === 'active' ? g.worktree : path.dirname(g.worktree), status:{type:where === 'active' ? 'active' : 'idle'},
    }})});
    await assert.rejects(runDesktopCodex({...g.options, threadId}), /工作树不匹配|正在工作/);
    assert.deepEqual(g.calls.map(c => c.method), ['model/list','thread/read']);
  }
});

test('failed ID persistence, unexpected native privileges and uncertain turn responses never replay work', async t => {
  const f = setup(t);
  await assert.rejects(runDesktopCodex({...f.options, onThread:() => { throw new Error('storage failed'); }}), /storage failed/);
  assert.deepEqual(f.calls.map(c => c.method), ['model/list','thread/start']);
  const g = setup(t, {'thread/start':() => ({
    thread:{id:threadId,ephemeral:false},model,cwd:g.worktree, approvalPolicy:'never',sandbox:{type:'dangerFullAccess'},
  })});
  await assert.rejects(runDesktopCodex(g.options), /权限/);
  assert.deepEqual(g.calls.map(c => c.method), ['model/list','thread/start']);
  const h = setup(t, {'turn/start':() => {throw new Error('connection lost');}});
  await assert.rejects(runDesktopCodex(h.options), /connection lost/);
  assert.equal(h.calls.filter(c => c.method === 'turn/start').length, 1);
});

test('the turn deadline protects both a missing start reply and a missing completion without replay', async t => {
  for (const acknowledged of [false, true]) {
    const f = setup(t, {'turn/start': () => acknowledged
      ? {turn:{id:'stalled', status:'inProgress', items:[]}} : new Promise(() => {})});
    let saved;
    await assert.rejects(runDesktopCodex({...f.options, turnTimeoutMs:30, onThread:id => { saved = id; }}), error =>
      error.code === 'CODEX_TURN_OUTCOME_UNKNOWN' && error.threadId === saved &&
      error.turnId === (acknowledged ? 'stalled' : undefined));
    assert.deepEqual(f.calls.map(c => c.method), ['model/list','thread/start','turn/start']);
    assert.equal(f.rpc.events.listenerCount('notice'), 0);
    assert.ok(f.rpc.closed);
  }
});

test('accepts a terminal turn/start response even if no separate completion notification arrives', async t => {
  const f = setup(t, {'turn/start': () => ({turn:{
    id:'fast', status:'completed', items:[{id:'m1', type:'agentMessage', text:'Completed.', phase:'final_answer'}],
  }})});
  assert.deepEqual(await runDesktopCodex({...f.options, turnTimeoutMs:1000}), {threadId,text:'Completed.'});
});

test('native namespaced Windows paths identify the same worktree', {skip:process.platform !== 'win32'}, async t => {
  const f = setup(t, {'thread/start': () => ({
    thread:{id:threadId,ephemeral:false}, model, cwd:path.toNamespacedPath(f.worktree),
    approvalPolicy:'never', sandbox:{type:'workspaceWrite',networkAccess:false},
  })});
  assert.equal((await runDesktopCodex(f.options)).threadId, threadId);
});
