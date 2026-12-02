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
  assert.match(await html.text(),/<html/i);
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
  const {job}=await created.json();
  let current;
  do {current=(await next()).jobs.find(j=>j.id===job.id);} while(current?.status!=='awaiting_approval');
  assert.ok(!current.events.some(e=>e.type==='review_started'));
  assert.equal((await post('/api/jobs/'+job.id+'/decision',{action:'approve'})).status,200);
  do {current=(await next()).jobs.find(j=>j.id===job.id);} while(current.status!=='completed');
  assert.ok(current.events.some(e=>e.type==='review_revise'));
  assert.ok(current.events.some(e=>e.type==='review_passed'));
  assert.equal((await post('/api/jobs/'+job.id+'/decision',{action:'approve'})).status,409);
  assert.equal((await (await fetch(app.url+'/api/state')).json()).jobs[0].status,'completed');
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
  const accepted=await submit();
  assert.equal(accepted.status,201);
  const {job}=await accepted.json();
  reviewer.authStatus='logged_out';
  const repeated=await submit();
  assert.equal(repeated.status,201);
  assert.equal((await repeated.json()).job.id,job.id);
});
