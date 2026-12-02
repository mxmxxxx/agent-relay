import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, stat, utimes, symlink, rm, rmdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { collectReview, reviewWorktree } from './review-worktree.mjs';

const exec=promisify(execFile);
async function git(cwd,...args) {
  return (await exec('git',['-c','user.name=Relay Fixture','-c','user.email=test@invalid.example','-c','core.autocrlf=false',...args],
    {cwd,windowsHide:true,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'}})).stdout.trim();
}
async function fixture(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'review-fixture-'));
  t.after(async()=>{
    assert.equal(path.dirname(dir),path.resolve(tmpdir())); assert.ok(path.basename(dir).startsWith('review-fixture-'));
    await rm(dir,{recursive:true,force:true});
  });
  const repo=path.join(dir,'repo'),worktree=path.join(dir,'linked');
  await mkdir(repo); await git(repo,'init','-q');
  await mkdir(path.join(repo,'src')); await writeFile(path.join(repo,'src','task.txt'),'baseline\n');
  await git(repo,'add','--','src/task.txt'); await git(repo,'commit','-qm','baseline');
  const baseCommit=await git(repo,'rev-parse','HEAD');
  await git(repo,'worktree','add','--detach','-q',worktree,baseCommit);
  const write=(name,data)=>writeFile(path.join(worktree,name),data);
  return {dir,repo,worktree,baseCommit,write,brief:'验收条件：含具体行为及测试依据。',allowedPaths:['src/**']};
}

test('real linked worktree covers committed, staged, unstaged, and independent new UTF-8 files',async t=>{
  const f=await fixture(t);
  await f.write('src/task.txt','committed\n'); await git(f.worktree,'commit','-qam','progress');
  await f.write('src/task.txt','staged\n'); await git(f.worktree,'add','--','src/task.txt');
  await f.write('src/task.txt','committed\n'); // Net workspace equals HEAD but index differs.
  await f.write('src/新文件.txt','新的实际成果\n');
  const collected=await collectReview(f);
  assert.deepEqual(collected.files,['src/task.txt','src/新文件.txt']);
  for (const line of ['-baseline','+committed','+staged','-staged','+新的实际成果'])
    assert.ok(collected.diff.includes(line),line);
  for (const name of ['已提交','已暂存','未暂存','未跟踪']) assert.ok(collected.diff.includes(name));
  assert.ok(!collected.diff.includes(f.dir));
  const seen=await reviewWorktree({...f,brief:f.brief+' 文件位于 '+f.worktree,reviewerCall:async({brief,draft,diff})=>{
    assert.ok(brief.includes('构建者自报测试'));assert.ok(brief.includes('无法亲自运行测试'));
    assert.ok(brief.includes('<worktree>'));assert.ok(!brief.includes(f.worktree));
    assert.ok(draft.includes(diff));return {verdict:'pass',text:'fixture verdict'};
  }});
  assert.equal(seen.verdict,'pass'); assert.equal(seen.fingerprint,collected.fingerprint);
});

test('literal filenames and directory scopes, out-of-scope change never reaches a reviewer',async t=>{
  const f=await fixture(t);
  await f.write('src/[id].txt','literal path\n');
  for(const allowedPaths of [['src'],['src/'],['src/[id].txt']]) assert.ok((await collectReview({...f,allowedPaths})).files.includes('src/[id].txt'));
  await f.write('outside.txt','unexpected change');
  let called=false;
  await assert.rejects(reviewWorktree({...f,reviewerCall:()=>{called=true;}}),/超出任务卡/);assert.equal(called,false);
  await assert.rejects(collectReview({...f,allowedPaths:['../']}),/路径/);
});

test('an mtime-only change outside the card is clean without updating the linked index',async t=>{
  const f=await fixture(t);
  await f.write('sum.mjs','export const sum = (a,b) => a+b;\n');
  const file=path.join(f.worktree,'src','task.txt'),past=new Date('2005-01-01T00:00:00Z');
  await utimes(file,past,past);
  const indexPath=path.resolve(f.worktree,await git(f.worktree,'rev-parse','--git-path','index'));
  const before=await readFile(indexPath),when=(await stat(indexPath)).mtimeMs;
  const collected=await collectReview({...f,allowedPaths:['sum.mjs']});
  assert.deepEqual(collected.files,['sum.mjs']);
  assert.deepEqual(await readFile(indexPath),before);
  assert.equal((await stat(indexPath)).mtimeMs,when);
  await f.write('src/task.txt','BASELINE\n');
  await assert.rejects(collectReview({...f,allowedPaths:['sum.mjs']}),/超出任务卡/);
});

test('the host Git checkout CRLF policy applies even when it comes from global config',async t=>{
  const f=await fixture(t);
  await f.write('sum.mjs','export const sum = (a,b) => a+b;\n');
  await f.write('src/task.txt','baseline\r\n');
  const config=path.join(f.dir,'global.gitconfig');
  await writeFile(config,'[core]\n    autocrlf = true\n');
  const moduleUrl=new URL('./review-worktree.mjs',import.meta.url).href;
  const job={repo:f.repo,worktree:f.worktree,baseCommit:f.baseCommit,allowedPaths:['sum.mjs']};
  const script="const {collectReview}=await import(process.argv[1]);const s=await collectReview(JSON.parse(process.argv[2]));console.log(JSON.stringify(s.files));";
  const inspect=()=>exec(process.execPath,['--input-type=module','-e',script,moduleUrl,JSON.stringify(job)],
    {cwd:f.worktree,windowsHide:true,env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:config}});
  const result=await inspect();
  assert.deepEqual(JSON.parse(result.stdout),['sum.mjs']);
  await writeFile(config,'[core]\n    autocrlf = false\n');
  await assert.rejects(inspect(),error=>error.stderr.includes('超出任务卡'));
});

test('raw documents, secrets, binary content, oversize files and patches are never partially reviewed',async t=>{
  const f=await fixture(t);
  async function rejected(name,data,pattern) {
    await f.write('src/'+name,data);
    let called=false;
    await assert.rejects(reviewWorktree({...f,reviewerCall:()=>{called=true;}}),pattern);
    assert.equal(called,false); await rm(path.join(f.worktree,'src',name));
  }
  await rejected('client-data.xlsx','hidden data',/客户原始资料/);
  await rejected('.env','irrelevant=true',/客户原始资料/);
  await rejected('.env.example','SERVICE_REGION=production',/实际值/);
  await rejected('token.txt','Authorization: Bearer '+'z'.repeat(30),/疑似凭据/);
  await rejected('binary.txt',Buffer.from([0,1,3,255]),/UTF-8|二进制/);
  await rejected('pointer.txt','version https://git-lfs.github.com/spec/v1\noid sha256:fixture\nsize 8388608\n',/LFS/);
  await rejected('huge.txt','x'.repeat(512*1024+1),/过大/);
  await rejected('patch.txt','y'.repeat(16_200),/上下文上限/);
  await rejected('local.txt',f.worktree+'/sensitive/name',/绝对路径/);
});

test('Git binary attributes on printable content prevent a text-only verdict',async t=>{
  const f=await fixture(t);
  await f.write('.gitattributes','src/asset.txt -diff\n');
  await f.write('src/asset.txt','looks like text\n');
  await assert.rejects(collectReview({...f,allowedPaths:['.gitattributes','src/**']}),/Git 属性/);
});

test('tracked symlink metadata is blocked even if Windows cannot create a live file symlink',async t=>{
  const f=await fixture(t);
  const oid=await git(f.repo,'rev-parse','HEAD:src/task.txt');
  await git(f.worktree,'update-index','--add','--cacheinfo','120000,'+oid+',src/link');
  await assert.rejects(collectReview(f),/符号链接/);
});

test('an exact file grant cannot authorize creating children under a replacement directory',async t=>{
  const f=await fixture(t);
  const original=path.join(f.worktree,'src','task.txt');
  await rm(original); await mkdir(original);
  await writeFile(path.join(original,'outside.txt'),'should block');
  await assert.rejects(collectReview({...f,allowedPaths:['src/task.txt']}),/超出任务卡/);
});

test('a directory junction or symlink cannot turn an index file into a file outside the working tree',async t=>{
  const f=await fixture(t);
  const external=path.join(f.dir,'outside');
  await mkdir(external);await writeFile(path.join(external,'task.txt'),'external sentinel');
  await rm(path.join(f.worktree,'src','task.txt'));await rmdir(path.join(f.worktree,'src'));
  try {await symlink(external,path.join(f.worktree,'src'),process.platform==='win32'?'junction':'dir');} catch(e) {
    if(e.code==='EPERM'){t.skip('symlink unavailable');return;} throw e;
  }
  await assert.rejects(collectReview({...f,allowedPaths:['src']}),/符号链接|联接点/);
});

test('approval applies to the collected fingerprint and cannot survive a changed working tree',async t=>{
  const f=await fixture(t);
  await f.write('src/task.txt','before review\n');
  await assert.rejects(reviewWorktree({...f,reviewerCall:async()=>{
    await f.write('src/task.txt','after review\n');return {verdict:'pass',text:'outdated'};
  }}),/审阅期间工作树发生变化/);
  await assert.rejects(reviewWorktree({...f,reviewerCall:async()=>({verdict:'maybe'})}),/未给出明确结论/);
  await assert.rejects(reviewWorktree(f),/受控的审阅回调/);
});

test('optional builder evidence is labeled, sanitized, bounded and never replaces complete diff evidence',async t=>{
  const f=await fixture(t);
  await f.write('src/task.txt','changed evidence\n');
  async function payload(report) {
    let captured;
    await reviewWorktree({...f,builderReport:report,reviewerCall:async data=>{
      captured=data;return {verdict:'revise',text:'fixture'};
    }});
    assert.ok(captured.diff.includes('+changed evidence'));return captured;
  }
  const clipped=await payload('Ran fixtures in '+f.worktree+' '+('测'.repeat(5_000)));
  assert.ok(clipped.builderReport.includes('构建者自报'));assert.ok(clipped.builderReport.includes('<worktree>'));
  assert.ok(clipped.builderReport.endsWith('（自报已节选）'));assert.ok(clipped.builderReport.length<=4000);
  assert.ok(!clipped.builderReport.includes(f.worktree));assert.ok(!clipped.draft.includes('Ran fixtures'));
  const secret=await payload('x'.repeat(5_000)+'\nAuthorization: Basic should-never-be-shared');
  const otherPath=await payload('Report touched /srv/unrelated/customer-dir');
  assert.equal(secret.builderReport,'');assert.equal(otherPath.builderReport,'');
});

test('an unrelated repository and empty worktree cannot be passed',async t=>{
  const f=await fixture(t);
  const second=await fixture(t);
  await assert.rejects(collectReview({...f,worktree:second.worktree}),/同一仓库/);
  await assert.rejects(collectReview(f),/没有可以审阅/);
});

test('parameterized user routes are reviewable without permitting literal machine paths', async t => {
  const f = await fixture(t);
  await f.write('src/task.txt', "router.get('/users/:id', handler)\n");
  const review = args => reviewWorktree({...f, brief:'实现 GET /users/{id}', reviewerCall:async input => {
    assert.match(input.diff, /users\/:id/);
    return {verdict:'pass', text:'fixture'};
  }, ...args});
  assert.equal((await review({})).verdict, 'pass');
  await assert.rejects(review({brief:'read /Users/other-user/file'}), /绝对路径/);
});
