import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const fail=(status,message)=>Object.assign(new Error(message),{status});
const here=path.dirname(fileURLToPath(import.meta.url));
const token=/^[a-f0-9]{32}$/;
const receiptPattern=/^GR-[a-f0-9]{16}$/;
function storage(root){return path.join(root,'grok-contact.json');}
function save(root,row){
  const tmp=path.join(root,'.contact-'+randomUUID()+'.tmp');
  fs.writeFileSync(tmp,JSON.stringify(row),{mode:0o600,flag:'wx'});
  fs.renameSync(tmp,storage(root));
}
function read(root){try{return JSON.parse(fs.readFileSync(storage(root),'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
export function challenge(root){
  fs.mkdirSync(root,{recursive:true});
  const old=read(root);
  if(old && Date.now()<old.expires && !old.verifiedAt) return old.nonce;
  const nonce=randomBytes(16).toString('hex');
  save(root,{nonce,receipt:'GR-'+randomBytes(8).toString('hex'),expires:Date.now()+60*60*1000,previousVerifiedAt:old?.verifiedAt||old?.previousVerifiedAt||null});
  return nonce;
}
export function contactState(root){
  const row=read(root);
  return {verifiedAt:row?.verifiedAt||row?.previousVerifiedAt||null,receivedAt:row?.receivedAt||null};
}
export function contactPage(root,nonce){
  const row=read(root);
  if(!token.test(nonce) || !row || row.nonce!==nonce || Date.now()>row.expires) throw fail(404,'本次连通测试已过期或不存在。');
  if(!row.receivedAt){row.receivedAt=new Date().toISOString();save(root,row);}
  return {card:'DEMO-01',receipt:row.receipt};
}
export function confirmContact(root,nonce,receipt){
  const row=read(root);
  if(!row || row.nonce!==nonce || !row.receivedAt || Date.now()>row.expires ||
    !receiptPattern.test(receipt) || !timingSafeEqual(Buffer.from(row.receipt),Buffer.from(receipt))) throw fail(409,'回执不匹配或已过期。');
  if(!row.verifiedAt){row.verifiedAt=new Date().toISOString();save(root,row);}
  return contactState(root);
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const root=path.resolve(process.env.RELAY_DATA_DIR||path.join(here,'data'));
  try{
    const [action,nonce,receipt]=process.argv.slice(2);
    if(action==='new') console.log(challenge(root));
    else if(action==='confirm') console.log(JSON.stringify(confirmContact(root,nonce,receipt)));
    else if(action==='status') console.log(JSON.stringify(contactState(root)));
    else throw new Error('node grok-contact.mjs new | status | confirm <challenge> <receipt>');
  }catch(e){console.error(e.message);process.exitCode=1;}
}
