#!/usr/bin/env node
import {createReadStream} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {reviewFromClaudeReceipt} from './external-review.mjs';

const usage = 'node import-review.mjs <Claude 回执.json 或 -> --title <标题> --commit <完整 SHA> [--recipient <接收席位>] [--save]';
const maximumReceiptBytes = 2 * 1024 * 1024;

export async function importReview(args, {stdin=process.stdin, fetchImpl=fetch, port=process.env.RELAY_PORT || '4317'} = {}) {
  const {values, positionals} = parseArgs({
    args, allowPositionals:true,
    options:{title:{type:'string'}, commit:{type:'string'}, recipient:{type:'string'}, save:{type:'boolean'}, help:{type:'boolean', short:'h'}}
  });
  if (values.help) return {usage};
  if (positionals.length !== 1 || !values.title || !values.commit) throw new Error(usage);
  const stream = positionals[0] === '-' ? stdin : createReadStream(positionals[0]);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const data = Buffer.from(chunk);
    bytes += data.length;
    if (bytes > maximumReceiptBytes) throw new Error('原始 JSON 回执超过 2 MiB。');
    chunks.push(data);
  }
  let text;
  try { text = new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks)); }
  catch { throw new Error('Claude JSON 回执需要有效的 UTF-8 编码。'); }
  let receipt;
  try { receipt = JSON.parse(text); }
  catch { throw new Error('无法解析 Claude JSON 回执。'); }
  const review = reviewFromClaudeReceipt(receipt, values);
  if (!values.save) return {preview:true, review};
  if (!/^\d+$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535) throw new Error('RELAY_PORT 无效。');
  const base = 'http://127.0.0.1:' + Number(port);
  const response = await fetchImpl(base + '/api/reviews/import', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(30_000),
    headers:{'Content-Type':'application/json','X-Relay-Action':'1'}, body:JSON.stringify(review)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '本机服务登记失败。');
  return {id:result.job.id, status:result.job.status, recipient:result.job.seat, model:review.model, commit:review.commit,
    url:base + '/workbench#collaboration/' + encodeURIComponent(result.job.id)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  importReview(process.argv.slice(2)).then(value => console.log(value.usage || JSON.stringify(value, null, 2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
