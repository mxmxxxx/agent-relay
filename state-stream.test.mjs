import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {createServer, get} from 'node:http';
import {createStateStream} from './state-stream.mjs';

class Client extends EventEmitter {
  frames = [];
  writable = true;
  write(frame) { this.frames.push(frame); return this.writable; }
  destroy() { this.emit('close'); }
}

test('slow dashboards drain to the latest snapshot, fast clients keep receiving state', t => {
  let version = 0, reads = 0;
  const stream = createStateStream(() => { reads++; return {version}; });
  t.after(() => stream.close());
  const slow = new Client(), fast = new Client();
  slow.writable = false;
  stream.connect(slow);
  assert.match(slow.frames[0], /retry: 1000\nevent: state/);
  version++;
  stream.publish();
  assert.equal(reads, 1);
  stream.connect(fast);
  version++; stream.publish();
  version++; stream.publish();
  assert.equal(slow.frames.length, 1);
  assert.equal(fast.frames.length, 3);
  slow.writable = true;
  const before = reads;
  slow.emit('drain');
  assert.equal(reads, before);
  assert.deepEqual(slow.frames.slice(1), fast.frames.slice(-1));
  assert.match(slow.frames[1], /"version":3/);
  slow.destroy();
  stream.publish();
  assert.equal(slow.frames.length, 2);
});

test('a paused HTTP dashboard receives the latest state after hitting the response high-water mark', {timeout:10000}, async t => {
  const padding = 'x'.repeat(128 * 1024);
  let version = 0;
  const stream = createStateStream(() => ({version, padding}));
  let outgoing, request;
  const server = createServer({highWaterMark:4096}, (_req, res) => {
    outgoing = res;
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    res.flushHeaders();
  });
  t.after(async () => {
    request?.destroy();
    stream.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', {signal:t.signal});
  request = get({host:'127.0.0.1', port:server.address().port, agent:false});
  const [reader] = await once(request, 'response', {signal:t.signal});
  reader.pause();
  stream.connect(outgoing);
  const queued = outgoing.writableLength;
  assert.ok(outgoing.writableNeedDrain);
  assert.ok(queued >= outgoing.writableHighWaterMark);
  while (version < 50) {
    version++;
    stream.publish();
  }
  assert.equal(outgoing.writableLength, queued);

  let buffer = '';
  const versions = [];
  reader.setEncoding('utf8');
  for await (const chunk of reader) {
    buffer += chunk;
    const frames = buffer.split('\n\n');
    buffer = frames.pop();
    for (const frame of frames) {
      const data = frame.split('\n').find(line => line.startsWith('data: '));
      if (data) versions.push(JSON.parse(data.slice(6)).version);
    }
    if (versions.includes(version)) break;
  }
  assert.deepEqual(versions, [0, 50]);
});
