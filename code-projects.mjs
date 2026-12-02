import {reviewCriteria} from './review-worktree.mjs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, readFile, readdir, lstat, writeFile, link, unlink } from 'node:fs/promises';

const execute = promisify(execFile);
const slug = /^[a-z0-9][a-z0-9-]{0,47}$/;
const cardId = /^[A-Za-z0-9][A-Za-z0-9-]{0,47}$/;
const problem = (code,message) => Object.assign(new Error(message),{status:code});
async function git(cwd,args) {
  const {stdout} = await execute('git',['-c','core.hooksPath='+ (process.platform==='win32'?'NUL':'/dev/null'),'-C',cwd,...args],
    {encoding:'utf8',windowsHide:true,timeout:30_000,maxBuffer:256*1024});
  return stdout.trim();
}
function registry(root) { return path.join(path.resolve(root),'code-projects'); }
function aliasCheck(alias) { if (!slug.test(alias)) throw problem(400,'项目代号须为小写字母、数字或连字符。'); }
export async function enroll(root,alias,repo) {
  aliasCheck(alias);
  if (!path.isAbsolute(repo)) throw problem(400,'登记项目时需要 Git 仓库的绝对路径。');
  const checkout=await realpath(repo);
  const top=await realpath(await git(checkout,['rev-parse','--show-toplevel']));
  if (top!==checkout) throw problem(400,'请登记仓库根目录。');
  const baseRef=await git(checkout,['symbolic-ref','--short','HEAD']);
  const record={repo:top,baseRef};
  const folder=registry(root);
  await mkdir(folder,{recursive:true,mode:0o700});
  const target=path.join(folder,alias+'.json');
  const pending=path.join(folder,'.'+randomUUID()+'.tmp');
  await writeFile(pending,JSON.stringify(record)+'\n',{mode:0o600,flag:'wx'});
  try { await link(pending,target); }
  catch(e) {
    if (e.code!=='EEXIST') throw e;
    const old=JSON.parse(await readFile(target,'utf8'));
    if (old.repo!==top || old.baseRef!==baseRef) throw problem(409,'代号已绑定其他仓库或基准分支，请另选代号。');
  } finally { await unlink(pending); }
  return record;
}
export async function projectNames(root) {
  try { return (await readdir(registry(root))).filter(s=>s.endsWith('.json') && slug.test(s.slice(0,-5))).map(s=>s.slice(0,-5)).sort(); }
  catch(e) { if (e.code==='ENOENT') return []; throw e; }
}
function field(lines,names) {
  for(const line of lines) {
    const m=/^\s*(?:[-*]\s+)?(?:\*\*)?([^:：*]+?)\s*[:：](?:\*\*)?\s*(.*)$/.exec(line);
    if(m && names.includes(m[1].trim().toLowerCase())) return m[2].trim();
  }
  return '';
}
function parseScope(input) {
  const raw=input.includes('\x60') ? [...input.matchAll(/\x60([^\x60]+)\x60/g)].map(m=>m[1]) : input.split(/[、,，]/);
  const paths=raw.map(x=>x.trim()).filter(Boolean);
  if (!paths.length || paths.some(p=>p.includes('\\') || /[:\x00-\x1f]/.test(p) || p.startsWith('/') ||
    p.split('/').some(s=>s==='.' || s==='..' || s.toLowerCase()==='.git') || /[*?[\]]/.test(p.replace(/\/\*\*$/,'')) )) {
    throw problem(400,'任务卡需要明确的仓库相对可改路径（文件、目录或目录/**）。');
  }
  return paths;
}
function progressRows(input) {
  return input.split(/\r?\n/).filter(l=>l.trim().startsWith('|')).map(l=>l.trim().split('|').slice(1,-1).map(s=>s.replaceAll('\x60','').trim()));
}
async function progressText(repo,table,baseRef,baseCommit) {
  const expected=baseCommit+'\nrefs/heads/'+baseRef;
  const checkout=()=>git(repo,['rev-parse','HEAD','--symbolic-full-name','HEAD']);
  if (await checkout()===expected) {
    const local=path.join(repo,table);
    let contents='';
    try {
      if (!(await lstat(local)).isFile() || (await realpath(local))!==local) throw problem(400,'进度表路径无效。');
      contents=await readFile(local,'utf8');
    } catch (error) {
      if (error.code!=='ENOENT') throw error;
    }
    if (await checkout()===expected) return contents;
  }
  return git(repo,['show',baseCommit+':'+table]);
}
function parseBuilderRole(value='') {
  const codex=/\bcodex\b/i.test(value);
  const antigravity=/\b(?:antigravity|agy)\b/i.test(value);
  if (codex===antigravity) return null;
  return antigravity ? 'antigravity' : 'codex';
}
function parseReviewerRole(value='') {
  if (/^\s*\x60?claude\b/i.test(value)) return 'claude';
  if (/^\s*\x60?(?:antigravity|agy)\b/i.test(value)) return 'antigravity';
  if (/^\s*\x60?codex\b/i.test(value)) return 'codex';
  return null;
}
export async function inspectCard(root,project,id) {
  aliasCheck(project);
  if (!cardId.test(id)) throw problem(400,'无效的任务卡编号。');
  let config;
  try { config=JSON.parse(await readFile(path.join(registry(root),project+'.json'),'utf8')); }
  catch(e){ if(e.code==='ENOENT') throw problem(404,'项目尚未登记。'); throw e; }
  const repo=await realpath(config.repo);
  const baseCommit=await git(repo,['rev-parse','--verify','refs/heads/'+config.baseRef+'^{commit}']);
  const cardFile='docs/tasks/'+id+'.md';
  let body;
  try { body=await git(repo,['show',baseCommit+':'+cardFile]); }
  catch { throw problem(404,'基准分支中未找到已提交的任务卡。'); }
  if (body.length>7500) throw problem(400,'任务卡超过本机审阅的 7500 字符上限。');
  try { reviewCriteria(body, repo, path.join(root, 'worktrees', project, id)); }
  catch (error) { throw problem(400, error.message); }
  const rows=body.split(/\r?\n/);
  const build=field(rows,['builder','席位 / 引擎','席位/引擎']);
  const review=field(rows,['reviewer','审查']);
  const builder=parseBuilderRole(build);
  const reviewer=parseReviewerRole(review);
  const branch=field(rows,['branch','分支']).replaceAll('\x60','');
  const allowedPaths=parseScope(field(rows,['allowed paths','可改路径']));
  const roleReady=Boolean(builder && reviewer && builder!==reviewer);
  const prefix='wp/'+id.toLowerCase()+'-';
  if (!branch.startsWith('wp/') || !branch.toLowerCase().startsWith(prefix) || !/^[A-Za-z0-9._-]+$/.test(branch.slice(prefix.length)) ||
    !(await git(repo,['check-ref-format','--branch',branch]).catch(()=>''))) throw problem(400,'分支须为有效的 Git 分支 wp/<卡号>-<短名>。');
  const table='docs/tasks/进度.md';
  let ready=false, status='';
  const tableEntry=await git(repo,['ls-tree',baseCommit,'--',table]);
  if (tableEntry) {
    if (!/^100(?:644|755) blob /.test(tableEntry)) throw problem(400,'进度表路径无效。');
    const row=progressRows(await progressText(repo,table,config.baseRef,baseCommit)).find(r=>r[0]===id);
    status=row?.[5]||'未列入进度表';
    ready=status==='待派' && row?.[6]===branch && parseBuilderRole(row?.[2])===builder && parseReviewerRole(row?.[3])===reviewer;
  } else {
    status=field(rows,['status','状态']);
    ready=/^(ready|待派)$/i.test(status);
  }
  const title=rows.find(l=>/^#\s/.test(l))?.replace(/^#\s+/,'')||id;
  return {project,card:id,title,branch,builder,reviewer,modelRoles:roleReady,eligible:ready && roleReady,status,allowedPaths,baseCommit,repo,baseRef:config.baseRef,cardFile,body};
}
export function publicCard(card) {
  const {repo,body,...rest}=card;
  return rest;
}
export function dispatchId(project,id) {
  const h=createHash('sha256').update('relay-code-v1/'+project+'/'+id).digest('hex');
  return [h.slice(0,8),h.slice(8,12),'5'+h.slice(13,16),'a'+h.slice(17,20),h.slice(20,32)].join('-');
}
export async function prepareWorktree(work) {
  const parent=path.dirname(work.worktree);
  await mkdir(parent,{recursive:true,mode:0o700});
  let exists=false;
  try { await lstat(work.worktree); exists=true; } catch(e) { if(e.code!=='ENOENT') throw e; }
  if (!exists) {
    try { await git(work.repo,['worktree','add','-b',work.branch,work.worktree,work.baseCommit]); }
    catch { throw problem(409,'无法创建独立 worktree。请检查任务分支是否已被其他人领取。'); }
  }
  const canonical=await realpath(work.worktree);
  const expected=path.join(await realpath(parent),path.basename(work.worktree));
  const common=async dir=>realpath(await git(dir,['rev-parse','--path-format=absolute','--git-common-dir']));
  if(canonical!==expected || await common(canonical)!==await common(work.repo) ||
     (await git(canonical,['symbolic-ref','--short','HEAD']))!==work.branch) throw problem(409,'worktree 身份或分支与任务不符。');
  await git(canonical,['merge-base','--is-ancestor',work.baseCommit,'HEAD']);
  return canonical;
}
