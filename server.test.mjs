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
  assert.deepEqual((await next()).jobs,[]);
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
