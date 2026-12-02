import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createEngine } from './engine.mjs';
import { createAdapters } from './adapters.mjs';
import { loginInstruction } from './public/agent-login.mjs';
import { createMailbox } from './mailbox.mjs';
import { codeService, modelMatchesBuilder } from './code-service.mjs';
import { inspectCard, publicCard } from './code-projects.mjs';
import { contactPage, contactState } from './grok-contact.mjs';

import { usageReader } from './usage.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const html = 'text/html; charset=utf-8';
const publicFiles = new Map([
  ['/', ['landing.html', html]], ['/index.html', ['landing.html', html]],
  ['/workbench', ['index.html', html]], ['/workbench/', ['index.html', html]],
]);
for (const file of ['landing.js', 'tally-view.mjs', 'tally-model.mjs', 'app.js', 'agent-map.mjs', 'handoff-log.mjs', 'local-agents.mjs', 'agent-login.mjs']) {
  publicFiles.set('/' + file, [file, 'text/javascript; charset=utf-8']);
}
for (const file of ['landing.css', 'styles.css', 'agent-map.css', 'local-agents.css']) {
  publicFiles.set('/' + file, [file, 'text/css; charset=utf-8']);
}
for (const file of ['hefu-mark.svg', 'hefu-mark-light.svg']) {
  publicFiles.set('/brand/' + file, ['brand/' + file, 'image/svg+xml']);
}
publicFiles.set('/brand/hefu-tally.webp', ['brand/hefu-tally.webp', 'image/webp']);
for (const icon of ['chatgpt','claude','grok','cue','antigravity','muse']) {
  publicFiles.set('/icons/' + icon + '.png', ['icons/' + icon + '.png', 'image/png']);
}
const fail=(code,message)=>Object.assign(new Error(message),{status:code});

async function payload(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw fail(415,'需要 JSON 请求。');
  const chunks=[]; let length=0;
  for await (const chunk of req) {
    length+=chunk.length;
    if (length>64000) throw fail(413,'请求内容过长。');
    chunks.push(chunk);
  }
  let obj;
  try { obj=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {throw fail(400,'JSON 内容无效。');}
  if (!obj || typeof obj!=='object' || Array.isArray(obj)) throw fail(400,'需要 JSON 对象。');
  return obj;
}

export async function launch({port=4317,dataDir=path.join(here,'data'),mailboxRoot='',liveEnabled=true,grok={},adapters:provided,detectAdapters}={}) {
  const detect=detectAdapters || (()=>provided || createAdapters({workspace:here,liveEnabled}));
  let adapters=provided || await detect();
  let agentsCheckedAt=new Date().toISOString();
  let pendingDetection=null;
  const clients=new Set();
  const usage=usageReader();
  let engine, mailbox, closing=false;
  function agentSnapshot(){
    const contact=contactState(dataDir);
    const agents=adapters.agents.map(a=>a.id==='grokbot' && contact.verifiedAt ?
      {...a,contactVerifiedAt:contact.verifiedAt,detail:'本机已确认此次连通测试返回的回执。确认时间 '+contact.verifiedAt} : a);
    return {agents,agentsCheckedAt,liveEnabled};
  }
  function snapshot(){
    return {jobs:engine.list(),...agentSnapshot(),mailbox:mailbox.state()};
  }
  function frame(){return 'event: state\ndata: '+JSON.stringify(snapshot())+'\n\n';}
  function publish(){
    if (closing || !engine || !mailbox || !clients.size) return;
    const message=frame();
    for(const client of clients) {
      if(client.writableLength>4*1024*1024) {client.destroy();clients.delete(client);}
      else client.write(message);
    }
  }
  let code=codeService({dataDir,adapters,liveEnabled});
  // Each stage keeps its own service until it finishes. The next stage reads the latest detection.
  engine=createEngine({
    dataDir, runStep:args=>code.runStep(args), onChange:publish,
    validateNewJob(input,work,directReview) {
      if(directReview) validateRun({...input,mode:'live',brief:input.draft}, 'review');
      else if(!work) validateRun(input);
    },
  });
  async function refreshAgents() {
    if(!pendingDetection) {
      pendingDetection=Promise.resolve().then(detect).then(next=>{
        const nextCode=codeService({dataDir,adapters:next,liveEnabled});
        adapters=next;
        code=nextCode;
        agentsCheckedAt=new Date().toISOString();
        publish();
        return agentSnapshot();
      }).catch(()=>{throw fail(503,'代理检测失败，请重试。已保留上次结果。');})
        .finally(()=>{pendingDetection=null;});
    }
    return pendingDetection;
  }
  try { mailbox=createMailbox({root:mailboxRoot,dataDir,grok,onChange:publish}); }
  catch(error){engine.close();throw error;}
  // A unit of work is addressed to a pair of selected local connectors. Mode and
  // role are checked server-side, even if a stale dashboard shows an old list.
  function validateRun(input, remainingStage, recheckLoginAtExecution=false) {
    if(input.mode==='live' && !liveEnabled) throw fail(403,'当前实例已关闭真实调用，请在启用真实调用后重试。');
    if(input.mode==='live' && input.liveConsent!==true) throw fail(403,'请确认向所选真实执行器发送任务。');
    if(input.builder===input.reviewer) throw fail(400,'请选择不同的起草者和审阅者。');
    if(typeof input.brief!=='string' || input.brief.length>8000) throw fail(400,'任务说明应在 8000 个字符以内。');
    for(const [id,role] of [[input.builder,'build'],[input.reviewer,'review']]) {
      if(remainingStage==='review' && role==='build') continue;
      const agent=adapters.agents.find(a=>a.id===id);
      if(!agent?.available || (agent.roles && !agent.roles.includes(role))) throw fail(400,'执行器不可用或角色不符。');
      if((input.mode==='demo')!==id.startsWith('demo-')) throw fail(400,'执行器与任务模式不符。');
      if(!recheckLoginAtExecution && input.mode==='live' && agent.authStatus==='logged_out') {
        throw fail(409,loginInstruction(agent)+'完成后到「本机代理」重新检测，再继续任务。');
      }
    }
  }
  const server=http.createServer(async (req,res)=>{
    const json=(status,obj)=>{
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(obj));
    };
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      const allowed=['127.0.0.1:'+server.address().port,'localhost:'+server.address().port];
      if(!allowed.includes(req.headers.host) || (req.headers.origin && req.headers.origin!=='http://'+req.headers.host)) throw fail(403,'需要本机同源连接。');
      const route=(req.url||'').split('?')[0];
      if(req.method==='GET' && route==='/api/usage') return json(200,await usage());
      if(req.method==='GET' && route==='/api/state') return json(200,snapshot());
      if(req.method==='GET' && route==='/api/agents') return json(200,agentSnapshot());
      if(req.method==='GET' && route==='/api/code/catalog') return json(200,await code.catalog());
      if(req.method==='GET' && route==='/license'){
        res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'});
        res.end(readFileSync(path.join(here,'LICENSE')));return;
      }
      if(req.method==='GET' && route==='/onboarding'){
        const guide=readFileSync(path.join(here,'GROK-ONBOARDING.md'));
        res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'});res.end(guide);return;
      }
      const preview=/^\/api\/code\/preview\/([\w-]+)\/([\w-]+)\/([a-z0-9_.-]+)$/.exec(route);
      if(req.method==='GET' && preview){
        const [,project,card,model]=preview;
        const c=publicCard(await inspectCard(dataDir,project,card));
        const catalog=await code.catalog();
        if(!catalog.models.includes(model) || !modelMatchesBuilder(c.builder || 'codex',model)) {
          throw fail(400,'该模型未列入本机目录或与卡片构建引擎不匹配。');
        }
        return json(200,{preview:true,selection:{project,card,model},card:c});
      }
      const contactRoute=/^\/contact\/([a-f0-9]{32})$/.exec(route);
      if(req.method==='GET' && contactRoute) return json(200,contactPage(dataDir,contactRoute[1]));
      const cardRoute=/^\/api\/code\/cards\/([\w-]+)\/([\w-]+)$/.exec(route);
      if(req.method==='GET' && cardRoute)
        return json(200,{card:publicCard(await inspectCard(dataDir,cardRoute[1],cardRoute[2]))});
      const jobRoute=/^\/api\/jobs\/([a-f0-9-]{36})$/.exec(route);
      if(req.method==='GET' && jobRoute){
        const job=engine.get(jobRoute[1]);
        if(!job) throw fail(404,'未找到任务。');
        return json(200,{job});
      }
      const codeJobRoute=/^\/api\/code\/jobs\/([a-f0-9-]{36})$/.exec(route);
      if(req.method==='GET' && codeJobRoute){
        const job=engine.get(codeJobRoute[1]);
        if(!job?.work) throw fail(404,'未找到代码任务。');
        return json(200,{job});
      }
      if(req.method==='GET' && route==='/api/events'){
        res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Connection':'keep-alive','X-Accel-Buffering':'no'});
        res.write('retry: 1000\n'+frame());clients.add(res);
        const beat=setInterval(()=>res.write(': heartbeat\n\n'),15000);beat.unref();
        res.on('close',()=>{clearInterval(beat);clients.delete(res);});return;
      }
      if(req.method==='GET' && publicFiles.has(route)) {
        const [file,mime]=publicFiles.get(route);
        const buf=readFileSync(path.join(here,'public',file));
        res.writeHead(200,{'Content-Type':mime});res.end(buf);return;
      }
      if(route==='/favicon.ico' && req.method==='GET'){res.writeHead(204);res.end();return;}
      if(req.method!=='POST') throw fail(404,'找不到这个页面。');
      if(req.headers['x-relay-action']!=='1') throw fail(403,'缺少本机操作标记。');
      const body=await payload(req);
      if(route==='/api/reviews') return json(201,{job:engine.createReview(body)});
      if(route==='/api/reviews/import') return json(200,{job:engine.importReview(body)});
      if(route==='/api/agents/refresh') return json(200,await refreshAgents());
      if(route==='/api/code/jobs') return json(201,{job:await code.submit(engine,body)});
      if(route==='/api/jobs') return json(201,{job:engine.create(body)});
      const matched=/^\/api\/jobs\/([a-f0-9-]{36})\/(decision|retry)$/.exec(route);
      if(!matched) throw fail(404,'找不到这个操作。');
      if(matched[2]==='decision'){
        const existing=engine.get(matched[1]);
        if(body.action==='approve' && existing?.status==='awaiting_approval' && existing.approvalAt==='handoff') {
          validateRun({...existing,liveConsent:true},'review');
        }
        return json(200,{job:engine.decide(matched[1],body)});
      }
      const retried=engine.retry(matched[1],job=>{
        if(job.work && (!liveEnabled || body.liveConsent!==true)) throw fail(403,'请确认重试代码任务。');
        if(job.mode==='live' && !job.work) validateRun({...job,liveConsent:body.liveConsent},job.nextStage,true);
      });
      return json(200,{job:retried});
    } catch(error) {
      if(res.headersSent) {res.destroy();return;}
      const status=Number.isInteger(error.status)?error.status:500;
      json(status,{error:status===500?'本机服务处理失败，请检查数据目录。':error.message});
    }
  });
  async function close() {
    if(closing)return;
    closing=true;
    for(const c of clients)c.end();clients.clear();
    mailbox.close();engine.close();
    if(server.listening) await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});
  }
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  }catch(error){await close();throw error;}
  return {url:'http://127.0.0.1:'+server.address().port,close};
}

async function main() {
  const {values}=parseArgs({options:{
    port:{type:'string'}, 'data-dir':{type:'string'},mailbox:{type:'string'},'demo-only':{type:'boolean'},help:{type:'boolean'}
  }});
  if(values.help){console.log('node server.mjs [--port 4317] [--data-dir DIR] [--mailbox /project/docs/mailbox] [--demo-only]');return;}
  const port=Number(values.port||4317);
  if(!Number.isInteger(port)||port<0||port>65535) throw new Error('Invalid port.');
  const sibling=path.join(here,'..','fde-01','docs','mailbox');
  const folder=values.mailbox??process.env.RELAY_MAILBOX??(existsSync(sibling)?sibling:'');
  const liveEnabled=!values['demo-only'] && process.env.RELAY_LIVE!=='0';
  const app=await launch({port,dataDir:path.resolve(values['data-dir']||process.env.RELAY_DATA_DIR||path.join(here,'data')),
    mailboxRoot:folder?path.resolve(folder):'',liveEnabled,
    grok:{enabled:!values['demo-only'] && process.env.RELAY_NOTIFY_GROK==='1',url:process.env.GROK_BOT_WEBHOOK_URL,key:process.env.GROK_BOT_WEBHOOK_KEY}});
  console.log('合符 HEFU  '+app.url+'/');
  let exiting=false;
  const stop=()=>{if(!exiting){exiting=true;app.close().then(()=>process.exit(0));}};
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(e=>{console.error(e.message);process.exitCode=1;});
}
