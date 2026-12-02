import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {usageSnapshot} from './usage.mjs';

test('bad or future Codex samples do not hide current quota windows or break other cards', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'hefu-usage-'));
  t.after(() => rm(home, {recursive:true, force:true}));
  const dir = path.join(home, '.codex/sessions');
  await mkdir(dir, {recursive:true});
  const now = Date.now();
  const valid = {used_percent:28, window_minutes:300, resets_at:Math.floor(now / 1000) + 600};
  const sample = (at, primary, secondary = null) => JSON.stringify({
    timestamp:new Date(at).toISOString(), payload:{rate_limits:{primary, secondary}}
  });
  await writeFile(path.join(dir, 'session.jsonl'), [
    sample(now - 3000, valid, {...valid, resets_at:1e20}),
    sample(now - 2000, {...valid, used_percent:-3}),
    sample(now - 1000, {...valid, resets_at:'unknown'}),
    sample(now + 1000, {...valid, used_percent:99})
  ].join('\n'));
  const result = await usageSnapshot({home, now});
  const account = result.apps.find(app => app.name === 'ChatGPT');
  assert.equal(account.metrics.length, 1);
  assert.equal(account.metrics[0].percent, 28);
  assert.equal(account.metrics[0].at, new Date(now - 3000).toISOString());
  assert.ok(result.apps.some(app => app.name === 'Claude Code'));
});
