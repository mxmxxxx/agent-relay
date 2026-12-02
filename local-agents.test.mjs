import test from 'node:test';
import assert from 'node:assert/strict';
import {latestGrokDispatch} from './public/local-agents.mjs';

test('Grok dispatch history uses the latest explicit live Grok seat across generic and code jobs', () => {
  const old={id:'old', mode:'live', seat:'grokbot', createdAt:'2025-01-01T00:00:00Z'};
  const code={id:'code', mode:'live', work:{seat:'GrokBot'}, createdAt:'2026-01-01T00:00:00Z'};
  const ignored=[
    {...code, mode:'demo'}, {...code, work:{seat:'codex-chat'}},
    {...old, seat:undefined}, {...old, createdAt:'invalid'},
    {...code, externalReview:{model:'test'}},
  ];
  assert.equal(latestGrokDispatch(ignored),null);
  assert.equal(latestGrokDispatch([...ignored,code,old]).id,'code');
  assert.equal(latestGrokDispatch([old,...ignored]).id,'old');
});
