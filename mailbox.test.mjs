import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createMailbox } from './mailbox.mjs';

const fakeGrok = { enabled: true, url: 'https://relay.invalid/test-only', key: 'test-fixture-only' };
const fixtureBody = 'PRIVATE BODY MUST STAY IN THE TEMPORARY MAILBOX';
const digest = data => createHash('sha256').update(data).digest('hex');

function fixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'relay-mailbox-'));
  const root = join(tmp, 'mailbox');
  const dataDir = join(tmp, 'state');
  mkdirSync(dataDir);
  for (const dir of ['to-lead', 'to-grok']) mkdirSync(join(root, dir), { recursive: true });
  const boxes = [];
  const hashes = new Map();
  t.after(() => {
    try {
      for (const box of boxes) box.close();
      // The relay may persist its own cursors; source mailbox files must stay byte-for-byte intact.
      const paths = ['to-grok','to-lead'].flatMap(dir =>
        readdirSync(join(root, dir)).map(file => join(root, dir, file)));
      assert.deepEqual(paths.sort(), [...hashes.keys()].sort());
      for (const file of paths) assert.equal(digest(readFileSync(file)), hashes.get(file));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  function letter(id, { needsReply = true, replyTo = '无', wp = 'D-01b', title = 'Status update' } = {}) {
    const [dir, seq] = id.split('/');
    const data = [
      '# ' + title, '',
      '- **编号：** ' + id, '- **时间：** 2026-11-27 12:05 UTC', '- **类型：** 回报',
      '- **工作包：** ' + wp, '- **回复：** ' + replyTo,
      '- **需要答复：** ' + (needsReply ? '是' : '否'), '', fixtureBody, '',
    ].join('\r\n');
    const file = join(root, dir, seq + '-message.md');
    writeFileSync(file, data, { flag: 'wx' });
    hashes.set(file, digest(data));
  }
  return {
    root, dataDir, letter,
    open(fetchImpl, onChange) {
      const box = createMailbox({ root, dataDir, grok: fakeGrok, fetchImpl, onChange });
      boxes.push(box);
      return box;
    },
    persisted() {
      return JSON.parse(readFileSync(join(dataDir, 'mail-index.json'), 'utf8'))[root];
    },
  };
}

// Less than the 15-second backup scan: a letter written here must be observed by fs.watch.
async function until(check) {
  const end = Date.now() + 4500;
  while (Date.now() < end) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail('Mailbox did not observe the expected event.');
}

const delivery = (box, id) => box.state().grok.deliveries.find(d => d.id === id);
const waitStatus = (box, id, status) => until(() => delivery(box, id)?.status === status);

test('a letter written just after startup is delivered even if its first watch event is lost', async t => {
  t.mock.method(fs, 'watch', () => Object.assign(new EventEmitter(), {close() {}}));
  const f = fixture(t);
  f.letter('to-grok/0001');
  let sent = 0;
  const box = f.open(async () => { sent++; return new Response(null, {status:200}); });
  f.letter('to-grok/0002');
  await waitStatus(box, 'to-grok/0002', 'accepted');
  assert.equal(delivery(box, 'to-grok/0001'), undefined);
  assert.equal(sent, 1);
});

test('watches both directories, ignores historical and FYI letters, sends only minimal metadata', async t => {
  const f = fixture(t);
  f.letter('to-grok/0001');
  const posts = [];
  let changes = 0;
  const box = f.open(async (url, init) => { posts.push({ url, init }); return new Response(null, { status: 200 }); },
    () => changes++);
  assert.equal(box.state().enabled, true);
  assert.deepEqual(posts, []);
  f.letter('to-grok/0002', { needsReply: false });
  f.letter('to-lead/0001');
  f.letter('to-grok/0003', { title: 'Private title', wp: 'D-01b extra private notes' });
  await waitStatus(box, 'to-grok/0003', 'accepted');
  assert.equal(box.state().letters.length, 4);
  assert.ok(changes >= 2);
  assert.equal(posts.length, 1);
  const [{ url, init }] = posts;
  assert.equal(url, fakeGrok.url);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  const headers = new Headers(init.headers);
  assert.equal(headers.get('authorization'), 'Bearer ' + fakeGrok.key);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(init.body), { event: 'lester.mail.received', letterId: 'to-grok/0003', workPackage: 'D-01b' });
  assert.ok(!JSON.stringify(box.state()).includes(fixtureBody));
  assert.equal(delivery(box, 'to-grok/0001'), undefined);
  assert.equal(delivery(box, 'to-grok/0002'), undefined);
});

test('acceptance is distinct from a matching opposite-direction reply, including batched replies', async t => {
  const f = fixture(t);
  const box = f.open(async () => new Response(null, { status: 200 }));
  f.letter('to-grok/0001');
  f.letter('to-grok/0002');
  await waitStatus(box, 'to-grok/0001', 'accepted');
  await waitStatus(box, 'to-grok/0002', 'accepted');
  f.letter('to-lead/0001', { needsReply: false, replyTo: 'to-grok/0100' });
  f.letter('to-lead/0002', { needsReply: false, replyTo: 'to-grok/0002extra' });
  f.letter('to-lead/0003', { needsReply: false, replyTo: '这不是 to-grok/0001 的回信' });
  await until(() => box.state().letters.length === 5);
  assert.equal(delivery(box, 'to-grok/0001').status, 'accepted');
  assert.equal(delivery(box, 'to-grok/0002').status, 'accepted');
  f.letter('to-lead/0004', { needsReply: false, replyTo: 'to-grok/0001、to-grok/0002' });
  await waitStatus(box, 'to-grok/0001', 'replied');
  await waitStatus(box, 'to-grok/0002', 'replied');
  assert.match(delivery(box, 'to-grok/0002').detail, /to-lead\/0004/);
});

test('records non-200 as failed and a broken connection as uncertain, with no re-delivery', async t => {
  const f = fixture(t);
  const attempts = [];
  const send = async (_, init) => {
    const { letterId } = JSON.parse(init.body);
    attempts.push(letterId);
    if (letterId.endsWith('0001')) throw new Error('simulated dropped connection');
    return new Response(null, { status: 202 });
  };
  let box = f.open(send);
  f.letter('to-grok/0001');
  f.letter('to-grok/0002');
  await waitStatus(box, 'to-grok/0001', 'uncertain');
  await waitStatus(box, 'to-grok/0002', 'failed');
  f.letter('to-grok/0003', { needsReply: false });
  await until(() => box.state().letters.length === 3);
  box.close();
  box = f.open(send);
  assert.equal(delivery(box, 'to-grok/0001').status, 'uncertain');
  assert.equal(delivery(box, 'to-grok/0002').status, 'failed');
  f.letter('to-lead/0001', { needsReply: false, replyTo: 'to-grok/0001' });
  await waitStatus(box, 'to-grok/0001', 'replied');
  assert.deepEqual(attempts.sort(), ['to-grok/0001', 'to-grok/0002']);
});

test('interrupted in-flight delivery is persisted as uncertain on restart and never replayed', async t => {
  const f = fixture(t);
  let respond;
  const first = f.open(() => new Promise(resolve => { respond = resolve; }));
  f.letter('to-grok/0001');
  await until(() => typeof respond === 'function');
  assert.equal(f.persisted().deliveries[0].status, 'sending');
  first.close();
  let unexpected = 0;
  const restored = f.open(async () => { unexpected++; return new Response(null, { status: 200 }); });
  assert.equal(delivery(restored, 'to-grok/0001').status, 'uncertain');
  assert.equal(f.persisted().deliveries[0].status, 'uncertain');
  respond(new Response(null, { status: 200 }));
  f.letter('to-grok/0002', { needsReply: false });
  await until(() => restored.state().letters.length === 2);
  assert.equal(delivery(restored, 'to-grok/0001').status, 'uncertain');
  assert.equal(unexpected, 0);
});
