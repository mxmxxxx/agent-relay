import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createAdapters, codexArguments, parseVendorOutput, parseCodexAuthStatus, parseClaudeAuthStatus, checkClaudeBeforeStep,
  antigravityCapabilities, antigravityInvocation, antigravityWorktreeCapabilities, antigravityCodeModels,
  antigravityWorktreeInvocation } from './adapters.mjs';

let adapters;
test('Codex status retains only recognized login states and distinguishes diagnostics from logout', () => {
  assert.equal(parseCodexAuthStatus(0,'WARNING: alias unavailable\nLogged in using ChatGPT'),'logged_in');
  assert.equal(parseCodexAuthStatus(0,'Logged in using an API key - fixture-mask'),'logged_in');
  assert.equal(parseCodexAuthStatus(1,'Not logged in'),'logged_out');
  assert.equal(parseCodexAuthStatus(1,'Not logged in',true),'unknown');
  assert.equal(parseCodexAuthStatus(1,'error: unknown command login'),'unknown');
  assert.equal(parseCodexAuthStatus(1,'Logged in using ChatGPT'),'unknown');
  assert.equal(parseCodexAuthStatus(0,'Unrecognized account response'),'unknown');
});
const unavailable = { codex: './codex', claude: './claude', antigravity: './agy' };
const job = {
  id: 'abc', title: '验收 <试验>', brief: '核对泥土运单；签认数量。<script>仅作任务文字</script>',
  mode: 'demo', builder: 'demo-builder', reviewer: 'demo-reviewer', events: [], revision: 0
};
before(async () => {
  adapters = await createAdapters({ workspace: tmpdir(), liveEnabled: true, executablePaths: unavailable });
});

test('two independent UTF-8 workers make and revise a runnable customer-specific checklist', async () => {
  const build = await adapters.runStep({ job, stage:'build' });
  assert.match(build.text, /核对泥土运单/);
  assert.match(build.text, /&lt;script&gt;仅作任务文字/);
  assert.match(build.text, /验收 &lt;试验&gt;/);
  const submitted = { ...job, events:[{type:'build_result',text:build.text}] };
  const first = await adapters.runStep({ job:submitted, stage:'review' });
  assert.equal(first.verdict,'revise');
  const revision = { ...submitted, revision:1, events:[...submitted.events, {type:'review_revise',text:first.text}] };
  const second = await adapters.runStep({job:revision,stage:'build'});
  assert.match(second.text,/验收示例/);
  const finalJob = { ...revision, events:[...revision.events, {type:'build_result',text:second.text}] };
  const decision = await adapters.runStep({job:finalJob,stage:'review'});
  assert.equal(decision.verdict,'pass');
  const body = second.text.match(/<script>(.*?)<\/script>/s)[1];
  let change, selected = 1;
  const count = {}, form = { elements:{length:3}, querySelectorAll(){return {length:selected};}, addEventListener(event,fn){assert.equal(event,'change');change=fn;} };
  vm.runInNewContext(body, { document:{ getElementById:id => id === 'checks' ? form : count } });
  change(); assert.equal(count.textContent, '1 / 3');
  selected = 0; change(); assert.equal(count.textContent, '0 / 3');
});

test('role, mode, and allowlisted executor boundaries', async () => {
  for (const overrides of [
    {mode:'live'}, {builder:'codex'}, {builder:'local-check'}, {builder:'any-path'}, {mode:'unsupported'}
  ]) await assert.rejects(adapters.runStep({job:{...job,...overrides},stage:'build'}));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(adapters.runStep({job,stage:'build',signal:controller.signal}), /取消/);
  const running = new AbortController();
  const pending = adapters.runStep({job,stage:'build',signal:running.signal});
  running.abort();
  await assert.rejects(pending,/取消/);
  for(const name of ['codex','claude','antigravity','grokbot'])
    assert.equal(adapters.agents.find(agent=>agent.id===name).available,false);
});

test('live local-check reports its limited scope and reads only the last build', async () => {
  const live = {...job, mode:'live', reviewer:'local-check'};
  assert.equal((await adapters.runStep({job:live,stage:'review'})).verdict,'revise');
  const valid = '根据提供的简报，核对本次成果。'.repeat(12);
  live.events = [{type:'build_result',text:'旧'}, {type:'build_result',text:valid}, {type:'review_revise',text:'very old'}];
  const result = await adapters.runStep({job:live,stage:'review'});
  assert.equal(result.verdict,'pass');
  assert.match(result.text,/内容正确性仍需审阅/);
  live.events.push({type:'build_result',text:valid+'\n```js\ninvalid'});
  assert.equal((await adapters.runStep({job:live,stage:'review'})).verdict,'revise');
});

test('Codex fixture preserves the vendor sandbox and gates optional features by installed help', () => {
  const flags = codexArguments(new Set(['shell_tool','unified_exec','hooks','apps','skip_host_skill_discovery']));
  assert.equal(flags[0],'exec');
  assert.equal(flags[flags.indexOf('--sandbox')+1],'read-only');
  assert.equal(flags.at(-1),'-');
  for (const required of ['--ephemeral','--ignore-user-config','--skip-git-repo-check','web_search="disabled"']) assert.ok(flags.includes(required));
  for (const feature of ['shell_tool','unified_exec','hooks','apps']) assert.equal(flags[flags.indexOf(feature)-1],'--disable');
  assert.ok(!flags.includes('computer_use'));
  assert.ok(!flags.some(flag=>/dangerously|bypass|--trust|--ignore-rules|approve-for-me|--ask-for-approval/.test(flag)));
});

test('live execution disabled keeps vendor jobs unavailable', async () => {
  const offline = await createAdapters({ workspace:path.resolve('.'), liveEnabled:false, executablePaths:unavailable });
  await assert.rejects(offline.runStep({job:{...job,mode:'live',reviewer:'local-check'},stage:'review'}));
});

test('provider output fixtures return final text or an explicit verdict without exposing errors', () => {
  const review = {verdict:'revise',text:'请补充用例'};
  assert.deepEqual(parseVendorOutput('codex','review',JSON.stringify(review)),review);
  const response = result => JSON.stringify({type:'result',subtype:'success',is_error:false,result});
  assert.deepEqual(parseVendorOutput('claude','build',response(' 初稿 ')),{text:'初稿'});
  assert.deepEqual(parseVendorOutput('claude','review',response(JSON.stringify(review))),review);
  assert.throws(()=>parseVendorOutput('claude','review',response('looks good')),/明确决定/);
  assert.throws(()=>parseVendorOutput('claude','build','{"is_error":true,"result":"secret-test-marker"}'),err=>!err.message.includes('secret-test-marker'));
  assert.throws(()=>parseVendorOutput('codex','build','x'.repeat(16_001)),/上限/);
});

test('Claude status retains only the login flag, and the next review rechecks after a local sign-in', async () => {
  assert.equal(parseClaudeAuthStatus('{"loggedIn":false,"email":"fixture"}'),'logged_out');
  assert.equal(parseClaudeAuthStatus('{"loggedIn":true,"token":"fixture"}'),'logged_in');
  assert.equal(parseClaudeAuthStatus('{"loggedIn":"false"}'),'unknown');
  assert.equal(parseClaudeAuthStatus('invalid'),'unknown');
  const states = ['logged_out','logged_in'], observed = [];
  const probe = async () => states.shift();
  const update = state => observed.push(state);
  await assert.rejects(checkClaudeBeforeStep('review',probe,update),
    {message:'Claude Code 尚未登录。运行 node claude-login.mjs，完成后从审阅阶段重试。'});
  await checkClaudeBeforeStep('review',probe,update);
  assert.deepEqual(observed,['logged_out','logged_in']);
});

test('Antigravity uses plan mode, requests the sandbox, and preserves native approval handling', () => {
  const basic = '  -p, --print prompt\n  --mode default|plan\n  --sandbox\n  --output-format text|json\n  --disable-slash-commands\n';
  assert.equal(antigravityCapabilities(basic),'json');
  assert.equal(antigravityCapabilities(basic.replace('--sandbox','--sandbox-other')),null);
  assert.equal(antigravityCapabilities(basic.replace('plan','auto')),null);
  assert.equal(antigravityCapabilities(basic+'  --input-format stream-json'),'stream');
  const prompt = '仅测试 UTF-8 和多行\n安全文本';
  for (const mode of ['json','stream']) {
    const result = antigravityInvocation(mode,prompt);
    assert.equal(result.args[result.args.indexOf('--mode')+1],'plan');
    assert.ok(result.args.includes('--sandbox'));
    assert.ok(!result.args.some(flag=>/skip-permissions|always-proceed|accept-edits/.test(flag)));
    if (mode === 'stream') {
      assert.ok(!result.args.includes(prompt));
      assert.equal(JSON.parse(result.input).message.content,prompt);
    } else {
      assert.equal(result.args.at(-2),'-p');
      assert.equal(result.args.at(-1),prompt);
    }
  }
});

test('Antigravity fixtures accept only the successful final response in either documented envelope', () => {
  const payload = {status:'SUCCESS',response:'本机夹具'};
  assert.deepEqual(parseVendorOutput('antigravity','build',JSON.stringify(payload)),{text:'本机夹具'});
  const review = {verdict:'pass',text:'满足要求'};
  const stream = [{event:'init',init:{}},{event:'step_update',step_update:{text_delta:'不应展示'}},
    {event:'result',result:{...payload,response:JSON.stringify(review)}}].map(x=>JSON.stringify(x)).join('\n');
  assert.deepEqual(parseVendorOutput('antigravity','review',stream),review);
  for (const invalid of ['{"status":"ERROR","response":"secret-fixture"}','{"event":"step_update"}','broken']) {
    assert.throws(()=>parseVendorOutput('antigravity','build',invalid),e=>e.message.includes('Antigravity')&&!e.message.includes('secret-fixture'));
  }
});

test('Antigravity worktree build requires sandbox plus an explicit edit mode and maps model tiers safely', () => {
  const planOnly = '  -p, --print prompt\n  --mode default|plan\n  --sandbox\n  --output-format text|json\n  --disable-slash-commands\n';
  assert.equal(antigravityWorktreeCapabilities(planOnly), null);
  assert.deepEqual(antigravityCodeModels(null), []);

  const autoWithModel = planOnly.replace('default|plan', 'default|plan|accept-edits|auto') +
    '  --input-format stream-json\n  --model <name>\n';
  const cap = antigravityWorktreeCapabilities(autoWithModel);
  assert.deepEqual(cap, { format: 'stream', editMode: 'auto', modelFlag: true });
  assert.deepEqual(antigravityCodeModels(cap), ['antigravity', 'antigravity-pro', 'antigravity-flash']);

  const defaultRun = antigravityWorktreeInvocation(cap, { prompt: 'Implement card', model: 'antigravity' });
  assert.equal(defaultRun.args[defaultRun.args.indexOf('--mode') + 1], 'auto');
  assert.ok(defaultRun.args.includes('--sandbox'));
  assert.ok(!defaultRun.args.includes('--model'));
  assert.equal(JSON.parse(defaultRun.input).message.content, 'Implement card');

  const proRun = antigravityWorktreeInvocation(cap, { prompt: 'Implement card', model: 'antigravity-pro' });
  assert.equal(proRun.args[proRun.args.indexOf('--model') + 1], 'gemini-4-carbon-high');
  assert.throws(() => antigravityWorktreeInvocation(cap, { prompt: 'Implement card', model: 'gpt-5-codex' }), /模型/);
});

test('starting from home or the filesystem root finds a user-installed CLI but excludes project executables', async t => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'relay-cli-home-')));
  t.after(() => rm(home, {recursive:true, force:true}));
  const project = path.join(home, 'project');
  const bin = path.join(home, '.local', 'bin');
  await Promise.all([mkdir(project), mkdir(bin, {recursive:true})]);
  const binaryName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  for (const folder of [bin, project]) {
    const file = path.join(folder, binaryName);
    if (process.platform === 'win32') await copyFile(process.execPath, file);
    else await writeFile(file, '#!/bin/sh\necho "--mode plan --sandbox --output-format json --disable-slash-commands --print"\n', {mode:0o755});
  }
  const moduleUrl = new URL('./adapters.mjs', import.meta.url).href;
  const probe = `
    const {createAdapters} = await import(process.argv[1]);
    const [workspace,external,internal] = process.argv.slice(2);
    for (const file of [external, internal]) {
      const result = await createAdapters({workspace, liveEnabled:true, executablePaths:{codex:'', claude:'', antigravity:file}});
      const agent = result.agents.find(a => a.id === 'antigravity');
      console.log(JSON.stringify({installed:agent.installed, available:agent.available}));
    }`;
  for (const cwd of [home, path.parse(home).root]) {
    const {stdout} = await promisify(execFile)(process.execPath, [
      '--input-type=module', '-e', probe, moduleUrl, project, path.join(bin,binaryName), path.join(project,binaryName)
    ], {cwd, env:{...process.env, HOME:home, USERPROFILE:home}});
    const [vendor, local] = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(vendor.installed, true);
    if (process.platform !== 'win32') assert.equal(vendor.available, true);
    assert.deepEqual(local, {installed:false,available:false});
  }
});
