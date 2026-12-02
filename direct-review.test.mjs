import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {runDispatch} from './dispatch.mjs';
import {launch} from './server.mjs';
import {createAdapters,parseVendorOutput} from './adapters.mjs';

const model='claude-fable-5-2';
const draft='  保留原稿缩进，审核此设计。\n';
const title='审核接口设计';
const verdict={text:'请添加错误处理。',verdict:'revise'};
const receipt={type:'result',subtype:'success',is_error:false,modelUsage:{[model]:{}},result:JSON.stringify(verdict)};

test('pinned reviews require a successful final receipt with one matching model', () => {
  const parse=value=>parseVendorOutput('claude','review',JSON.stringify(value),16000,model);
  assert.deepEqual(parse(receipt),{...verdict,actualModel:model});
  for (const modelUsage of [undefined,{},[],{'claude-other-1':{}},{[model]:{},'claude-other-1':{}}]) {
    assert.throws(()=>parse({...receipt,modelUsage}),/所选模型/);
  }
  assert.throws(()=>parse({...receipt,type:'assistant'}),/所选模型/);
  assert.throws(()=>parse({...receipt,is_error:true}));
});

test('direct-review CLI sends only the original material to the named reviewer and preserves terminal receipts', async t => {
  const dir=await mkdtemp(join(tmpdir(),'hefu-direct-http-'));
  const calls=[];
  const agents=[{id:'claude',roles:['review'],available:true,authStatus:'logged_in'}];
  const adapters={agents, async runStep(args) {
    calls.push(args.stage);
    assert.equal(args.stage,'review');
    assert.equal(args.job.brief,draft);
    assert.equal(args.job.directReview.model,model);
    return {...verdict,actualModel:model};
  }};
  let app=await launch({port:0,dataDir:dir,adapters});
  t.after(async()=>{await app.close(); await rm(dir,{recursive:true,force:true});});
  const cli=(args,stdin=draft)=>runDispatch(args,{port:new URL(app.url).port, stdin:Readable.from([stdin])});
  const args=['review','claude',title,'-','--model',model];
  const preview=await cli(args);
  assert.equal(preview.data.preview,true);
  assert.equal(preview.data.selection.draftLength,draft.length);
  assert.deepEqual(calls,[]);
  assert.equal((await (await fetch(app.url+'/api/state')).json()).jobs.length,0);
  const post=(route,body)=>fetch(app.url+route,{method:'POST', headers:{'Content-Type':'application/json','X-Relay-Action':'1'},body:JSON.stringify(body)});
  const input={title,draft,reviewer:'claude',model};
  assert.equal((await post('/api/reviews',input)).status,403);
  const damaged=Buffer.from(JSON.stringify({...input,draft:'A#Z',liveConsent:true}));
  damaged[damaged.indexOf('A#Z')+1]=0xff;
  const badRequest=await fetch(app.url+'/api/reviews',{method:'POST',headers:{'Content-Type':'application/json','X-Relay-Action':'1'},body:damaged});
  assert.equal(badRequest.status,400);
  assert.deepEqual(calls,[]);
  assert.equal((await post('/api/reviews',{...input,liveConsent:true,draft:'x'.repeat(8001)})).status,400);
  assert.equal((await post('/api/reviews',{...input,liveConsent:true,model:'fable'})).status,400);
  const {job:created,taskUrl}=(await cli([...args,'--live'])).data;
  assert.equal(taskUrl,app.url+'/workbench#collaboration/'+created.id);
  const waited=(await cli(['wait',created.id,'4'])).data;
  assert.equal(waited.taskUrl,taskUrl);
  let result=waited.job;
  assert.equal(result.status,'changes_requested');
  assert.deepEqual(result.directReview,{model,actualModel:model,verdict:'revise'});
  assert.equal(result.nextStage,null);
  assert.equal(result.builder,undefined);
  assert.deepEqual(result.events.map(e=>[e.type,e.from,e.to]),[
    ['created','codex-chat','claude'],['review_started','system','claude'],['review_revise','claude','codex-chat'],
  ]);
  assert.equal(result.events[0].text,draft);
  assert.equal(result.events.at(-1).text,verdict.text);
  assert.equal((await post('/api/jobs/'+result.id+'/retry',{liveConsent:true})).status,409);
  assert.deepEqual(calls,['review']);
  await app.close();
  app=await launch({port:0,dataDir:dir,liveEnabled:false,adapters});
  result=(await cli([...args,'--live'])).data.job;
  assert.equal(result.id,created.id);
  assert.equal(result.status,'changes_requested');
  const conflict=await post('/api/reviews',{...input,requestId:created.requestId,draft:'Different',liveConsent:true});
  assert.equal(conflict.status,409);
  assert.deepEqual(calls,['review']);
});

test('workbench submissions preserve the draft and both handoff directions on an idempotent retry', async t => {
  const dir = await mkdtemp(join(tmpdir(),'hefu-workbench-review-'));
  const agents = [{id:'claude',roles:['review'],available:true}];
  const calls = [];
  const app = await launch({port:0,dataDir:dir,adapters:{agents,async runStep({job,stage}) {
    calls.push([job.brief,stage]);
    return {...verdict,actualModel:model};
  }}});
  t.after(async () => {await app.close(); await rm(dir,{recursive:true,force:true});});
  const request = {title,draft,model,reviewer:'claude',seat:'workbench',requestId:crypto.randomUUID()};
  const post = updates => fetch(app.url+'/api/reviews',{method:'POST',
    headers:{'Content-Type':'application/json','X-Relay-Action':'1'},body:JSON.stringify({...request,...updates})});
  assert.equal((await post({})).status,403);
  assert.equal((await post({seat:'unknown',liveConsent:true})).status,400);
  const first = await post({liveConsent:true});
  assert.equal(first.status,201);
  const {job} = await first.json();
  assert.equal(job.seat,'workbench');
  const retried = await post({liveConsent:true});
  assert.equal((await retried.json()).job.id,job.id);
  assert.equal((await post({seat:'codex-chat',liveConsent:true})).status,409);
  const result = (await runDispatch(['wait',job.id,'4'],{port:new URL(app.url).port})).data.job;
  assert.deepEqual(calls,[[draft,'review']]);
  assert.equal(result.status,'changes_requested');
  assert.deepEqual(result.events.map(e=>[e.from,e.to]),[['workbench','claude'],['system','claude'],['claude','workbench']]);
});

test('interrupted direct reviews retry at review and a mismatched model cannot complete', async t => {
  const dir=await mkdtemp(join(tmpdir(),'hefu-direct-retry-'));
  const agents=[{id:'claude',roles:['review'],available:true}];
  const calls=[];
  const started=Promise.withResolvers();
  const adapters={agents,async runStep({stage,signal}) {
    calls.push(stage);
    if(calls.length===1) {
      started.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    }
    return {text:'OK',verdict:'pass',actualModel:calls.length===2?'unverified':model};
  }};
  let app=await launch({port:0,dataDir:dir,adapters});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const post=async (route,body)=>await (await fetch(app.url+route,{method:'POST',headers:{'Content-Type':'application/json','X-Relay-Action':'1'},body:JSON.stringify(body)})).json();
  const {job}=await post('/api/reviews',{reviewer:'claude',model,title,draft,liveConsent:true});
  const route='/api/jobs/'+job.id;
  await started.promise;
  await app.close();
  app=await launch({port:0,dataDir:dir,adapters});
  const get=async()=> (await (await fetch(app.url+route)).json()).job;
  assert.equal((await get()).status,'interrupted');
  const retry=async expected=>{
    const response=await post(route+'/retry',{liveConsent:true});
    assert.equal(response.job.nextStage,'review');
    for(let i=0;i<100;i++){const row=await get();if(row.status===expected)return row;await delay(10);}
    assert.fail('review did not reach '+expected);
  };
  const failed=await retry('failed');
  assert.equal(failed.directReview.actualModel,null);
  const passed=await retry('completed');
  assert.equal(passed.directReview.actualModel,model);
  assert.equal(passed.directReview.verdict,'pass');
  assert.deepEqual(calls,['review','review','review']);
});

test('Claude executable receives the pinned model and original draft with tools disabled', {skip:process.platform==='win32'}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'hefu-direct-vendor-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const executable=join(dir,'claude');
  const program=`#!${process.execPath}
const a=process.argv.slice(2);
if(a[0]==='--help') console.log('--model --safe-mode --print --tools --disallowedTools --strict-mcp-config --disable-slash-commands --no-session-persistence --output-format --no-chrome --system-prompt');
else if(a[0]==='auth') console.log('{"loggedIn":true}');
else {
  const d=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
  if(a[a.indexOf('--model')+1]!==${JSON.stringify(model)} || a[a.indexOf('--tools')+1]!=='' ||
     !a.includes('--strict-mcp-config') || !a.includes('--safe-mode') || d.draft!==${JSON.stringify(draft)}) process.exit(1);
  console.log(${JSON.stringify(JSON.stringify(receipt))});
}`;
  await writeFile(executable,program,{mode:0o700});
  const adapters=await createAdapters({workspace:import.meta.dirname,liveEnabled:true,executablePaths:{claude:executable,codex:'',antigravity:''}});
  const item=adapters.agents.find(a=>a.id==='claude');
  assert.equal(item.available,true);
  const output=await adapters.runStep({job:{mode:'live',directReview:{model},reviewer:'claude',title,brief:draft},stage:'review'});
  assert.deepEqual(output,{...verdict,actualModel:model});
});


test('direct review stdin rejects damaged bytes and preserves valid multibyte text and BOM', async () => {
  const args=['review','claude',title,'-','--model',model,'--live'];
  await assert.rejects(runDispatch(args,{stdin:Readable.from([Buffer.from([0x61,0xff,0x62])]),
    fetchImpl:()=>assert.fail('damaged draft posted')}), /UTF-8/);
  const original='\ufeff  审核🎯\n';
  const bytes=Buffer.from(original);
  const result=await runDispatch(args,{stdin:Readable.from([bytes.subarray(0,6),bytes.subarray(6)]),
    fetchImpl:async (url,init)=>Response.json({draft:JSON.parse(init.body).draft})});
  assert.equal(result.data.draft,original);
});
