#!/usr/bin/env node
import { setTimeout as delay } from 'node:timers/promises';

const usage = `Agent Relay · 本机代码派工
  node dispatch.mjs models
  node dispatch.mjs inspect <project> <card>
  node dispatch.mjs submit <project> <card> <model> [seat] [--live]
  node dispatch.mjs status <jobId>
  node dispatch.mjs wait <jobId> [seconds]

submit 默认预览；--live 提交真实 Codex 编写与 Claude 审阅。wait 默认最多等待 600 秒。
端口默认为 4317，可用 RELAY_PORT 指定本机服务端口。`;

function print(data) {
  process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

function segment(value) {
  if (!value || ['.', '..'].includes(value) || /[/\\\x00-\x1f]/.test(value)) {
    throw new Error('项目、卡号或任务 ID 格式无效。');
  }
  return encodeURIComponent(value);
}

async function main(args) {
  if (!args.length || ['--help', '-h', 'help'].includes(args[0])) {
    console.log(usage);
    return;
  }
  const [command, ...rest] = args;
  const wantsLive = rest.includes('--live');
  if (rest.filter(s => s === '--live').length > 1 || (wantsLive && command !== 'submit') ||
      rest.some(s => s.startsWith('-') && s !== '--live')) {
    throw new Error(usage);
  }
  const values = rest.filter(s => s !== '--live');
  const port = process.env.RELAY_PORT || '4317';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('RELAY_PORT 必须是 1 至 65535 之间的本机端口。');
  }
  const base = 'http://127.0.0.1:' + port;
  async function request(path, body) {
    let response;
    try {
      response = await fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers: body ? {'Content-Type': 'application/json', 'X-Relay-Action': '1'} : {},
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(30000)
      });
    } catch (error) {
      throw new Error('无法从本机 Agent Relay 取得响应（' + base + '）。' + (error.cause?.code || error.message));
    }
    let data;
    try { data = await response.json(); }
    catch { throw new Error('Agent Relay 返回了非 JSON 响应，HTTP ' + response.status + '。'); }
    if (!response.ok) throw new Error('HTTP ' + response.status + ' · ' + (data.error || 'Agent Relay 请求失败。'));
    return data;
  }

  if (command === 'models' && !values.length) {
    print(await request('/api/code/catalog'));
    return;
  }
  if ((command === 'inspect' && values.length === 2) ||
      (command === 'submit' && values.length >= 3 && values.length <= 4)) {
    const [project, card, model, seat] = values;
    const inspectPath = '/api/code/cards/' + segment(project) + '/' + segment(card);
    if (command === 'inspect') {
      print(await request(inspectPath));
      return;
    }
    const payload = {project, card, model};
    if (seat !== undefined) payload.seat = seat;
    if (wantsLive) print(await request('/api/code/jobs', {...payload, liveConsent: true}));
    else {
      const inspected = await request(inspectPath);
      print({preview: true, selection: payload, card: inspected.card});
    }
    return;
  }
  if ((command === 'status' && values.length === 1) ||
      (command === 'wait' && values.length >= 1 && values.length <= 2)) {
    const [id, secondsText = '600'] = values;
    if (!/^\d+$/.test(secondsText) || !Number.isSafeInteger(Number(secondsText))) {
      throw new Error('等待时间须为非负整数秒。');
    }
    const jobPath = '/api/code/jobs/' + segment(id);
    const deadline = Date.now() + Number(secondsText) * 1000;
    while (true) {
      const {job} = await request(jobPath);
      if (!job || String(job.id) !== id) throw new Error('服务返回的任务编号与请求不一致。');
      if (command === 'status' || !['queued', 'building', 'reviewing'].includes(job.status)) {
        print({job});
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        print({job, timedOut: true});
        process.exitCode = 2;
        return;
      }
      await delay(Math.min(2000, remaining));
    }
  }
  throw new Error(usage);
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(JSON.stringify({error: error.message}) + '\n');
  process.exitCode = 1;
});
