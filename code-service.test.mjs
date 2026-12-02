import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {enroll} from './code-projects.mjs';
import {launch} from './server.mjs';

test('HTTP code dispatch gates a ready card, reuses its thread, and resumes review against the worktree diff', {timeout:60000}, async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'relay-code-http-'));
  const data = path.join(folder, 'relay-data');
  const repo = path.join(folder, 'repo');
  let service;
  t.after(async () => {
    await service?.close();
    await rm(folder, {recursive:true,force:true,maxRetries:4,retryDelay:100});
  });

  const sourceFile = 'src/version.txt';
  const initial = 'generation=1\n';
  const changed = 'generation=2\n';
  const git = (cwd, ...args) => execFileSync('git', [
    '-c','user.name=Relay Test','-c','user.email=relay@example.invalid','-c','commit.gpgsign=false',
    '-c','core.hooksPath='+path.join(folder,'empty-hooks'),'-C',cwd,...args
  ], {encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true}).trim();
  await mkdir(path.join(repo,'docs','tasks'), {recursive:true});
  await mkdir(path.join(repo,'src'));
  git(repo,'init','-b','main');
  git(repo,'config','core.autocrlf','false');
  await writeFile(path.join(repo,sourceFile),initial);
  for (const [id, status, reviewer] of [['T-01','ready','Claude'], ['T-02','blocked','Claude'], ['T-03','ready','Codex']]) {
    const text = [
      '# '+id+' Update the version', '- builder: Codex', '- reviewer: '+reviewer,
      '- branch: wp/'+id+'-version','- allowed paths: src/**','- status: '+status,
      '', 'Change the generation number to 2 and preserve the trailing newline.'
    ].join('\n');
    await writeFile(path.join(repo,'docs','tasks',id+'.md'),text);
  }
  git(repo,'add','.');
  git(repo,'commit','-m','Create task fixtures');
  const base = git(repo,'rev-parse','HEAD');
  await enroll(data,'fixture',repo);

  const threadId = '01234567-89ab-4cde-89ab-0123456789ab';
  const model = 'fixture-codex';
  const receipt = 'Validated the generation number change in src/version.txt.';
  const builds = [];
  const reviews = [];
  let suspendReview = true;
  const adapters = {
    agents:[{id:'codex',available:true,roles:['build']},{id:'claude',available:true,roles:['review']}],
    codeModels: async () => [model],
    async codeBuild({worktree,model:chosen,prompt,onThread}) {
      assert.equal(chosen,model);
      assert.match(prompt,/T-01/);
      assert.equal(git(worktree,'branch','--show-current'),'wp/T-01-version');
      builds.push(worktree);
      onThread(threadId);
      await writeFile(path.join(worktree,sourceFile),changed);
      return {text:'Build ready for inspection.'};
    },
    async codeReview(input,signal) {
      reviews.push(input);
      if (suspendReview) {
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}));
        throw new Error('Test reviewer interrupted at service shutdown.');
      }
      return {verdict:'pass',text:receipt};
    }
  };
  async function start(liveEnabled=true) {
    service = await launch({port:0,dataDir:data,liveEnabled,adapters});
  }
  async function request(route,body) {
    const response = await fetch(service.url+route, body === undefined ? undefined : {
      method:'POST',headers:{'Content-Type':'application/json','X-Relay-Action':'1'},body:JSON.stringify(body)
    });
    return {status:response.status,data:await response.json()};
  }
  async function waitFor(jobId,predicate) {
    const until = Date.now()+20000;
    let job;
    do {
      const response = await request('/api/code/jobs/'+jobId);
      assert.equal(response.status,200);
      job = response.data.job;
      if (predicate(job)) return job;
      if (job.status === 'failed') assert.fail(JSON.stringify(job.events.at(-1)));
      await delay(40);
    } while(Date.now()<until);
    assert.fail('Timed out waiting for code job, last status '+job?.status);
  }

  await start();
  assert.deepEqual((await request('/api/code/catalog')).data,{models:[model],projects:['fixture']});
  const preview=await request('/api/code/preview/fixture/T-01/'+model);
  assert.equal(preview.data.preview,true);
  assert.equal(preview.data.card.eligible,true);
  assert.deepEqual((await request('/api/state')).data.jobs,[]);
  const card = (await request('/api/code/cards/fixture/T-01')).data.card;
  assert.equal(card.eligible,true);
  assert.equal(card.baseCommit,base);
  assert.deepEqual(card.allowedPaths,['src/**']);
  const spec = {project:'fixture',card:'T-01',model,seat:'grok-helper',liveConsent:true};
  const post = body => request('/api/code/jobs',body);
  assert.equal((await post({...spec,liveConsent:false})).status,403);
  assert.equal((await post({...spec,model:'unlisted-model'})).status,400);
  for (const ineligible of ['T-02','T-03']) {
    assert.equal((await request('/api/code/cards/fixture/'+ineligible)).data.card.eligible,false);
    assert.equal((await post({...spec,card:ineligible})).status,409);
  }
  assert.deepEqual((await request('/api/state')).data.jobs,[]);
  assert.equal(builds.length,0);
  for (const agent of adapters.agents) {
    agent.authStatus='logged_out';
    const blocked=await post(spec);
    assert.equal(blocked.status,409);
    assert.match(blocked.data.error,agent.id==='codex' ? /codex login/ : /claude-login/);
    agent.authStatus='logged_in';
  }
  assert.deepEqual((await request('/api/state')).data.jobs,[]);

  const seats=['grok-helper','grok-helper','another-dispatcher','another-dispatcher'];
  const submissions=await Promise.all(seats.map(seat=>post({...spec,seat})));
  const accepted=submissions.find(r=>r.status===201);
  assert.ok(accepted,'one seat must claim the card');
  const jobId=accepted.data.job.id;
  spec.seat=accepted.data.job.work.seat;
  submissions.forEach((r,i)=>{
    if(seats[i]===spec.seat) {
      assert.equal(r.status,201);
      assert.equal(r.data.job.id,jobId);
    } else {
      assert.equal(r.status,409);
    }
  });
  const first = await waitFor(jobId,j => j.status === 'reviewing' && reviews.length===1);
  assert.equal(first.codexThreadId,threadId);
  assert.equal(first.events.filter(e=>e.type==='codex_thread').length,1);
  assert.deepEqual(builds,[first.work.worktree]);
  assert.equal(await readFile(path.join(repo,sourceFile),'utf8'),initial);
  assert.equal(git(repo,'status','--porcelain'),'');
  assert.equal(await readFile(path.join(first.work.worktree,sourceFile),'utf8'),changed);
  assert.equal(first.work.baseCommit,base);
  assert.deepEqual(reviews[0].files,[sourceFile]);
  assert.match(reviews[0].diff,/^-generation=1\r?$/m);
  assert.match(reviews[0].diff,/^\+generation=2\r?$/m);
  assert.match(reviews[0].builderReport,/Build ready for inspection\./);
  assert.match(reviews[0].builderReport,/自报/);

  await service.close();
  suspendReview=false;
  await start();
  const recovered=(await request('/api/code/jobs/'+jobId)).data.job;
  assert.equal(recovered.status,'interrupted');
  assert.equal(recovered.nextStage,'review');
  assert.equal(recovered.codexThreadId,threadId);
  assert.equal(recovered.work.worktree,first.work.worktree);
  assert.equal((await post(spec)).data.job.id,jobId);
  assert.equal((await request('/api/jobs/'+jobId+'/retry',{})).status,403);
  assert.equal((await request('/api/jobs/'+jobId+'/retry',{liveConsent:true})).status,200);
  const done = await waitFor(jobId,j=>j.status==='completed');
  assert.equal(done.codexThreadId,threadId);
  assert.equal(builds.length,1);
  assert.equal(reviews.length,2);
  assert.equal(reviews[0].fingerprint,reviews[1].fingerprint);
  assert.ok(done.events.some(e=>e.type==='review_passed' && e.from==='claude' && e.text===receipt));
  adapters.agents[0].authStatus='logged_out';
  assert.equal((await post(spec)).data.job.status,'completed');
  await service.close();
  await start(false);
  assert.equal((await post({...spec,liveConsent:false})).data.job.id,jobId);
  assert.equal((await post({...spec,seat:'different-seat'})).status,409);
  assert.equal((await post({...spec,card:'T-02'})).status,403);
  assert.equal(builds.length,1);
  assert.equal(reviews.length,2);
  assert.deepEqual((await request('/api/state')).data.jobs.map(j=>j.id),[jobId]);
});
