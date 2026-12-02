import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launch } from './server.mjs';

test('HTTP, live SSE, local workers, approval before review and automatic return', {timeout:20000}, async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'relay-http-'));
  const app=await launch({port:0,dataDir:dir,liveEnabled:false});
  const abort=new AbortController();
  t.after(async()=>{abort.abort();await app.close();await rm(dir,{recursive:true,force:true});});
  const post=(route,data,extra={})=>fetch(app.url+route,{method:'POST',
    headers:{'Content-Type':'application/json','X-Relay-Action':'1',...extra},body:JSON.stringify(data)});
  const html=await fetch(app.url+'/');
  const landing=await html.text();
  assert.match(landing,/\/workbench#jobs/);
  assert.match(landing,/\/landing\.js/);
  const workspace=await (await fetch(app.url+'/workbench')).text();
  assert.match(workspace,/id="agents-workspace"/);
  assert.match(workspace,/\/app\.js/);
  for (const [asset, mime] of [
    ['/brand/hefu-mark.svg','image/svg+xml'], ['/brand/hefu-tally.webp','image/webp'],
    ['/license','text/plain'], ['/tally-model.mjs','text/javascript'], ['/tally-view.mjs','text/javascript'],
    ['/local-agents.mjs','text/javascript'], ['/state-sync.mjs','text/javascript'], ['/local-agents.css','text/css'],
  ]) {
    const response=await fetch(app.url+asset);
    assert.equal(response.status,200);
    assert.ok(response.headers.get('content-type').startsWith(mime));
    await response.arrayBuffer();
  }
  const spec={mode:'demo',builder:'demo-builder',reviewer:'demo-reviewer',title:'Acceptance',brief:'Prepare a field test.',approval:true,approvalAt:'handoff'};
  assert.equal((await post('/api/jobs',spec,{Origin:'https://example.invalid'})).status,403);
  assert.equal((await post('/api/jobs',spec,{'X-Relay-Action':''})).status,403);
  assert.equal((await post('/api/jobs',{...spec,mode:'live',builder:'claude',reviewer:'codex',liveConsent:true})).status,403);
  assert.equal((await post('/api/jobs',{...spec,reviewer:'demo-builder'})).status,400);
  const stream=await fetch(app.url+'/api/events',{signal:abort.signal});
  assert.match(stream.headers.get('content-type'),/text\/event-stream/);
  const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer='';
  async function next(){
    while(!buffer.includes('\n\n')) {
      const {value,done}=await reader.read();assert.equal(done,false);buffer+=value;
    }
    const pos=buffer.indexOf('\n\n');
    const first=buffer.slice(0,pos);buffer=buffer.slice(pos+2);
    const line=first.split('\n').find(l=>l.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)):next();
  }
  const initial=await next();
  assert.deepEqual(initial.jobs,[]);
  assert.equal(initial.liveEnabled,false);
  const created=await post('/api/jobs',spec);assert.equal(created.status,201);
  const receipt=await created.json(), {job}=receipt;
  assert.ok(initial.instanceId);
  assert.equal(initial.instanceId,receipt.instanceId);
  assert.ok(receipt.revision>initial.revision);
  let current;
  do {current=(await next()).jobs.find(j=>j.id===job.id);} while(current?.status!=='awaiting_approval');
  assert.ok(!current.events.some(e=>e.type==='review_started'));
  assert.equal((await post('/api/jobs/'+job.id+'/decision',{action:'approve'})).status,200);
  do {current=(await next()).jobs.find(j=>j.id===job.id);} while(current.status!=='completed');
  assert.ok(current.events.some(e=>e.type==='review_revise'));
  assert.ok(current.events.some(e=>e.type==='review_passed'));
  const repeated=await post('/api/jobs/'+job.id+'/decision',{action:'approve'});
  assert.equal(repeated.status,409);
  assert.match((await repeated.json()).error,/已不在待审批/);
  const final=await (await fetch(app.url+'/api/state')).json();
  assert.equal(final.jobs[0].status,'completed');
  assert.ok(final.revision>receipt.revision);
  assert.equal(final.instanceId,receipt.instanceId);
});

test('a known logged-out reviewer blocks new live work before the builder runs', async t => {
  const dir=await mkdtemp(path.join(tmpdir(),'relay-login-'));
  const reviewer={id:'claude',available:true,roles:['review'],authStatus:'logged_out'};
  let calls=0;
  const adapters={
    agents:[{id:'codex',available:true,roles:['build']},reviewer],
    runStep:async ({stage})=>{
      calls++;
      return stage==='build' ? {text:'Draft'} : {text:'Reviewed',verdict:'pass'};
    }
  };
  const app=await launch({port:0,dataDir:dir,adapters});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const spec={mode:'live',liveConsent:true,builder:'codex',reviewer:'claude',title:'First task',
    brief:'Review this draft.',approval:true,requestId:'2a2b5d32-09ca-4743-9f43-818c41c0f9e3'};
  const submit=()=>fetch(app.url+'/api/jobs',{method:'POST',headers:{'Content-Type':'application/json','X-Relay-Action':'1'},body:JSON.stringify(spec)});
  const blocked=await submit();
  assert.equal(blocked.status,409);
  assert.match((await blocked.json()).error,/claude-login/);
  assert.equal(calls,0);
  const empty=await (await fetch(app.url+'/api/state')).json();
  assert.equal(empty.liveEnabled,true);
  assert.deepEqual(empty.jobs,[]);
  reviewer.authStatus='logged_in';
  adapters.agents[0].authStatus='logged_out';
  const blockedBuilder=await submit();
  assert.equal(blockedBuilder.status,409);
  assert.match((await blockedBuilder.json()).error,/codex login/);
  assert.equal(calls,0);
  adapters.agents[0].authStatus='logged_in';
  const accepted=await submit();
  assert.equal(accepted.status,201);
  const {job}=await accepted.json();
  reviewer.authStatus='logged_out';
  const repeated=await submit();
  assert.equal(repeated.status,201);
  assert.equal((await repeated.json()).job.id,job.id);
  reviewer.available=false;
  assert.equal((await (await submit()).json()).job.id,job.id);
  const conflict=await fetch(app.url+'/api/jobs',{method:'POST',headers:{'Content-Type':'application/json','X-Relay-Action':'1'},
    body:JSON.stringify({...spec,title:'Changed brief'})});
  assert.equal(conflict.status,409);

});

test('demo-only restart keeps live handoffs pending while allowing final acceptance and idempotent replay', async t => {
  const dir=await mkdtemp(path.join(tmpdir(),'relay-restart-approval-'));
  const roles=[{id:'codex',available:true,roles:['build']},{id:'claude',available:true,roles:['review']}];
  let calls = 0;
  const adapters={agents:roles, runStep:async ({stage})=>{
    calls++;
    return stage==='build' ? {text:'Draft'} : {text:'Reviewed',verdict:'pass'};
  }};
  let app=await launch({port:0,dataDir:dir,adapters});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const post=(route,body)=>fetch(app.url+route,{method:'POST',headers:{'Content-Type':'application/json','X-Relay-Action':'1'},body:JSON.stringify(body)});
  const spec={mode:'live',liveConsent:true,builder:'codex',reviewer:'claude',title:'Handoff',brief:'Draft',approval:true,approvalAt:'handoff',
    requestId:'b9b24cbd-0bb5-4dba-a407-266d898f539c'};
  const handoff=(await (await post('/api/jobs',spec)).json()).job;
  const final=(await (await post('/api/jobs',{...spec,approvalAt:'finish',requestId:undefined})).json()).job;
  await app.close();
  app=await launch({port:0,dataDir:dir,liveEnabled:false,adapters});
  assert.equal((await (await post('/api/jobs',spec)).json()).job.id,handoff.id);
  const decide=(job,action)=>post('/api/jobs/'+job.id+'/decision',{action});
  assert.equal((await decide(handoff,'approve')).status,403);
  const held=(await (await fetch(app.url+'/api/jobs/'+handoff.id)).json()).job;
  assert.equal(held.status,'awaiting_approval');
  assert.equal(held.handoffApproved,false);
  assert.equal((await (await decide(final,'approve')).json()).job.status,'completed');
  assert.equal((await (await decide(handoff,'reject')).json()).job.status,'rejected');
  assert.equal(calls,3);
});

test('concurrent agent refreshes share a probe and switch future stages without interrupting a running worker', {timeout:10000}, async t => {
  const dir=await mkdtemp(path.join(tmpdir(),'relay-refresh-'));
  const buildStarted=Promise.withResolvers(), finishBuild=Promise.withResolvers();
  const probeStarted=Promise.withResolvers(), finishProbe=Promise.withResolvers(), reviewStarted=Promise.withResolvers();
  const calls=[];
  const team=[
    {id:'codex',available:true,roles:['build']},
    {id:'claude',available:true,roles:['review'],authStatus:'logged_in'},
    {id:'grokbot',available:false,roles:[]}
  ];
  const initial={
    agents:team, codeModels:async()=>['previous'],
    async runStep({stage,signal}) {
      calls.push('previous:'+stage);
      buildStarted.resolve();
      await finishBuild.promise;
      assert.equal(signal.aborted,false);
      return {text:'Original draft'};
    }
  };
  const refreshed={
    agents:team.map(agent=>({...agent,installed:true})), codeModels:async()=>['fresh'],
    async runStep({stage}) {
      calls.push('fresh:'+stage);
      reviewStarted.resolve();
      return {text:'Reviewed original draft',verdict:'pass'};
    }
  };
  let probes=0, failProbe=false;
  const app=await launch({port:0,dataDir:dir,adapters:initial,detectAdapters:async()=>{
    probes++;
    if(failProbe) throw new Error('fixture discovery failure');
    probeStarted.resolve();
    await finishProbe.promise;
    return refreshed;
  }});
  t.after(async()=>{
    finishProbe.resolve();finishBuild.resolve();await app.close();await rm(dir,{recursive:true,force:true});
  });
  const get=async route=>(await fetch(app.url+route)).json();
  const post=(route,body={})=>fetch(app.url+route,{method:'POST',
    headers:{'Content-Type':'application/json','X-Relay-Action':'1'},body:JSON.stringify(body)});
  const check=()=>post('/api/agents/refresh');
  assert.deepEqual((await get('/api/code/catalog')).models,['previous']);
  const created=await post('/api/jobs',{mode:'live',liveConsent:true,builder:'codex',reviewer:'claude',
    title:'Refresh fixture',brief:'Review this draft.',approval:false});
  assert.equal(created.status,201);
  await buildStarted.promise;
  const first=check();
  await probeStarted.promise;
  const second=check();
  const active=await get('/api/state');
  assert.equal(active.jobs.length,1);
  assert.equal(active.jobs[0].status,'building');
  assert.ok(!active.agents[0].installed);
  finishProbe.resolve();
  for (const response of await Promise.all([first,second])) {
    assert.equal(response.status,200);
    assert.equal((await response.json()).agents[0].installed,true);
  }
  assert.equal(probes,1);
  assert.deepEqual(calls,['previous:build']);
  assert.deepEqual((await get('/api/code/catalog')).models,['fresh']);
  finishBuild.resolve();
  await reviewStarted.promise;
  assert.deepEqual(calls,['previous:build','fresh:review']);
  const checkedAt=(await get('/api/state')).agentsCheckedAt;
  failProbe=true;
  assert.equal((await check()).status,503);
  const retained=await get('/api/agents');
  assert.equal(retained.agentsCheckedAt,checkedAt);
  assert.equal(retained.agents[0].installed,true);
  failProbe=false;
  assert.equal((await check()).status,200);
  assert.equal(probes,3);
  assert.equal((await get('/api/state')).jobs.length,1);
});
