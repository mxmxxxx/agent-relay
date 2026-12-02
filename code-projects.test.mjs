import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {enroll,inspectCard,projectNames,prepareWorktree,dispatchId} from './code-projects.mjs';

test('registered card comes from its committed base, honors readiness, keeps edits in one worktree',async t=>{
  const temp=await mkdtemp(path.join(os.tmpdir(),'relay-card-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const root=path.join(temp,'state'), repo=path.join(temp,'repo');
  await mkdir(path.join(repo,'docs','tasks'),{recursive:true});
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','-C',repo,...args],{stdio:'pipe'}).toString().trim();
  git('init','-b','main');
  const card='# T-01 example\n- builder: Codex\n- reviewer: Claude\n- branch: wp/T-01-test\n- allowed paths: src/**\n- status: ready\n\nImplement GET /users/:id in src.';
  const file=path.join(repo,'docs','tasks','T-01.md');
  await writeFile(file,card);await writeFile(path.join(repo,'orig'),'ok');
  git('add','.');git('commit','-m','Initial fixture');
  await enroll(root,'fixture',repo);await enroll(root,'fixture',repo);
  assert.deepEqual(await projectNames(root),['fixture']);
  await writeFile(file,card.replace('src/**','other'));
  const info=await inspectCard(root,'fixture','T-01');
  assert.deepEqual(info.allowedPaths,['src/**']);assert.equal(info.eligible,true);
  await assert.rejects(inspectCard(root,'fixture','../test'),/编号/);
  const work={...info,worktree:path.join(temp,'trees','fixture','T-01')};
  await prepareWorktree(work);await prepareWorktree(work);
  await writeFile(path.join(work.worktree,'orig'),'changed');assert.equal(await readFile(path.join(repo,'orig'),'utf8'),'ok');
  assert.equal(git('branch','--show-current'),'main');
  await assert.rejects(prepareWorktree({...work,worktree:path.join(temp,'second')}),/分支/);
  assert.notEqual(dispatchId('fixture','T-01'),dispatchId('fixture','T-02'));
  await writeFile(path.join(repo,'docs','tasks','进度.md'),'| T-01 | Task | Codex | Claude | none | 等前置 | wp/T-01-test | |');
  git('add','docs/tasks/进度.md');git('commit','-m','Track readiness');
  assert.equal((await inspectCard(root,'fixture','T-01')).eligible,false);
  await writeFile(path.join(repo,'docs','tasks','进度.md'),'| T-01 | Task | Codex | Claude | none | 待派 | wp/T-01-test | |');
  assert.equal((await inspectCard(root,'fixture','T-01')).eligible,true);
  git('switch','-c','other-planning');
  assert.equal((await inspectCard(root,'fixture','T-01')).eligible,false);
  git('add','docs/tasks/进度.md');git('commit','-m','Schedule the card on another branch');
  for (const checkout of ['other-planning','--detach']) {
    git('switch',checkout);
    const inspected=await inspectCard(root,'fixture','T-01');
    assert.equal(inspected.baseCommit,git('rev-parse','main'));
    assert.equal(inspected.status,'等前置');
    assert.equal(inspected.eligible,false);
  }
  git('switch','main');
  await rm(path.join(repo,'docs','tasks','进度.md'));
  assert.equal((await inspectCard(root,'fixture','T-01')).eligible,false);
  await writeFile(path.join(repo,'docs','tasks','T-02.md'),
    '# T-02 agy task\n- builder: Antigravity\n- reviewer: Claude\n- branch: wp/T-02-agy\n- allowed paths: src/**\n- status: ready\n\nImplement via Antigravity.');
  await writeFile(path.join(repo,'docs','tasks','T-03.md'),
    '# T-03 self review\n- builder: Antigravity\n- reviewer: agy\n- branch: wp/T-03-self\n- allowed paths: src/**\n- status: ready\n\nMust reject same vendor.');
  git('add','-A');git('commit','-m','Add Antigravity cards');
  const agyCard=await inspectCard(root,'fixture','T-02');
  assert.equal(agyCard.eligible,true);
  assert.equal(agyCard.builder,'antigravity');
  assert.equal(agyCard.reviewer,'claude');
  assert.equal((await inspectCard(root,'fixture','T-03')).eligible,false);
  for (const [id,branch] of [['T-04','wp/T-04-example.lock'],['T-05','wp/T-05-example.'],['T-06','wp/T-06-']]) {
    const cardPath='docs/tasks/'+id+'.md';
    await writeFile(path.join(repo,cardPath),card.replaceAll('T-01',id).replace('wp/'+id+'-test',branch));
    git('add',cardPath);git('commit','-m','Register '+id);
    await assert.rejects(inspectCard(root,'fixture',id),{status:400,message:/分支/});
  }
  await writeFile(file, card + '\nPrivate fixture /Users/another-person/Documents/file.txt');
  git('add', 'docs/tasks/T-01.md');git('commit', '-m', 'Add unreviewable brief');
  await assert.rejects(inspectCard(root, 'fixture', 'T-01'), {status:400, message:/绝对路径/});
});
