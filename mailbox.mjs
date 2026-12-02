import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const dirs = ['to-lead', 'to-grok'];
const nofollow = fs.constants.O_NOFOLLOW || 0;

function lettersIn(root) {
  const letters = [];
  for (const dir of dirs) {
    const folder = path.join(root, dir);
    if (!fs.lstatSync(folder).isDirectory()) throw new Error('信箱子目录无效');
    for (const entry of fs.readdirSync(folder, {withFileTypes:true})) {
      const match = /^(\d{4,})-[\w-]+\.md$/i.exec(entry.name);
      if (!entry.isFile() || !match) continue;
      let fd;
      try {
        fd = fs.openSync(path.join(folder, entry.name), fs.constants.O_RDONLY | nofollow);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) continue;
        const head = Buffer.alloc(8192);
        const count = fs.readSync(fd, head, 0, head.length, 0);
        const lines = head.toString('utf8', 0, count).replace(/^\uFEFF/, '').split(/\r?\n/);
        const info = {};
        for (const line of lines.slice(1, 15)) {
          if (line.trim() && !line.startsWith('- **')) break;
          const field = /^- \*\*(.+?)[：:]\*\*\s*(.*)$/.exec(line);
          if (field) info[field[1]] = field[2].trim().slice(0,180);
        }
        const id = dir + '/' + match[1];
        if (!lines[0].startsWith('# ') || info['编号'] !== id || !['是','否'].includes(info['需要答复'])) continue;
        const declared = info['时间']?.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d)(?::(\d\d))? UTC$/);
        const at = declared ? declared[1]+'T'+declared[2]+':'+(declared[3] || '00')+'Z' : stat.mtime.toISOString();
        letters.push({id,at,title:lines[0].slice(2,182),kind:info['类型'] || '',
          from:dir==='to-lead'?'Grok Bot':'Claude lead',to:dir==='to-lead'?'Claude lead':'Grok Bot',
          workPackage:info['工作包'] || '',replyTo:info['回复'] || '',needsReply:info['需要答复']==='是'});
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      } finally { if (fd !== undefined) fs.closeSync(fd); }
    }
  }
  return letters.sort((a,b)=>b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
}

export function createMailbox({root, dataDir, onChange, grok={}, fetchImpl=fetch}) {
  const configured = Boolean(grok.enabled && grok.url && grok.key);
  if (configured) {
    const url = new URL(grok.url);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Grok Bot webhook needs an HTTPS URL without user info.');
  }
  let letters=[], detail=root?'正在读取信箱':'此设备尚未指定信箱目录', ready=false, closed=false, timer, sweep;
  const watchers=new Map();
  const stateFile=path.join(dataDir,'mail-index.json');
  let saved = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile,'utf8')) : {};
  const key=root ? path.resolve(root) : '';
  // Keep independent cursors per mailbox, including when a different checkout is selected.
  const box = saved[key] || {seen:[], deliveries:[], baseline:false};
  const seen = new Set(box.seen);
  function commit() {
    box.seen=[...seen]; saved[key]=box;
    const tmp=stateFile+'.'+randomUUID()+'.tmp';
    fs.writeFileSync(tmp,JSON.stringify(saved),{mode:0o600});
    fs.renameSync(tmp,stateFile);
  }
  function state() {
    return {enabled:ready,detail,letters:letters.slice(0,160),grok:{configured,deliveries:box.deliveries.slice(-100).reverse().map(d=>({...d}))}};
  }
  function notify() { if (!closed) onChange?.(); }
  async function send(letter,attempt) {
    try {
      const wp=letter.workPackage.match(/^[A-Za-z]{1,4}-\d{1,4}[a-z]?\b/)?.[0] || null;
      const response=await fetchImpl(grok.url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
        headers:{Authorization:'Bearer '+grok.key,'Content-Type':'application/json'},
        body:JSON.stringify({event:'lester.mail.received',letterId:letter.id,workPackage:wp})});
      await response.body?.cancel();
      if (attempt.status !== 'replied') {
        attempt.status=response.status===200?'accepted':'failed';
        attempt.detail=response.status===200?'Grok Bot 已接单，等待编号匹配的回信':'接收端返回 HTTP '+response.status;
      }
    } catch {
      if (attempt.status !== 'replied') { attempt.status='uncertain'; attempt.detail='送达结果未知，请先检查 Bot 的 routine 记录。'; }
    }
    if (closed) return;
    commit(); notify();
  }
  let recovered=false;
  for (const d of box.deliveries) { if (d.status==='sending') { d.status='uncertain'; d.detail='上次运行在发送时中断，请核实回执。'; recovered=true; }}
  if (recovered) commit();
  function scan() {
    if (closed || !root) return;
    const before=JSON.stringify(state());
    try {
      const next=lettersIn(root);
      const first=!box.baseline;
      const pending=[];
      let dirty=first;
      const replies=new Map();
      for (const l of next.filter(l=>l.id.startsWith('to-lead/'))) {
        const refs=l.replyTo.split(/[,，、]/).map(s=>s.trim());
        if (refs.length && refs.every(id=>/^to-(?:grok|lead)\/\d{4,}$/.test(id))) {
          for (const id of refs) if (id.startsWith('to-grok/')) replies.set(id,l.id);
        }
      }
      for (const letter of [...next].reverse()) {
        if (seen.has(letter.id)) continue;
        seen.add(letter.id); dirty=true;
        if (first || !configured || !letter.needsReply || !letter.id.startsWith('to-grok/') || replies.has(letter.id)) continue;
        const d={id:letter.id,at:new Date().toISOString(),status:'sending',detail:'正在通知 Grok Bot'};
        box.deliveries.push(d); pending.push([letter,d]);
      }
      for (const d of box.deliveries) {
        if (replies.has(d.id) && d.status!=='replied') {
          d.status='replied'; d.detail='收到回信 '+replies.get(d.id); dirty=true;
        }
      }
      letters=next; box.baseline=true; ready=true; detail='文件变动即时更新 · 仅显示信头';
      if (dirty || pending.length) commit();
      for (const args of pending) void send(...args);
    } catch { ready=false; detail='无法读取信箱或保存投递记录，请检查本机路径及权限。'; }
    if (JSON.stringify(state())!==before) notify();
  }
  function scheduleScan() { clearTimeout(timer); timer=setTimeout(scan,120); timer.unref?.(); }
  function attach() {
    for(const dir of dirs){
      if(watchers.has(dir)) continue;
      try {
        const w=fs.watch(path.join(root,dir),{persistent:false},scheduleScan);
        w.on('error',()=>{w.close();watchers.delete(dir);scheduleScan();});
        watchers.set(dir,w);
      } catch { /* A missing folder can appear while the application is open. */ }
    }
  }
  if (root) {
    attach();
    scan();
    // A file can arrive after the baseline but before the OS starts delivering watch events.
    scheduleScan();
    sweep=setInterval(()=>{attach();scan();},15000);
    sweep.unref();
  }
  return {state,close(){closed=true;clearTimeout(timer);clearInterval(sweep);for(const w of watchers.values()) w.close();}};
}
