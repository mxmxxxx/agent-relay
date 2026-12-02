import test from 'node:test';
import assert from 'node:assert/strict';
import {createStateOrder} from './public/state-sync.mjs';

const stamp = (revision, instanceId = 'relay-a') => ({instanceId, revision});

test('old snapshots cannot undo accepted jobs or approvals, and unrelated job replies can cross', () => {
  const order = createStateOrder();
  assert.ok(order.snapshot(stamp(1)));
  assert.ok(order.mutation(stamp(4)));
  assert.ok(order.mutation(stamp(3)));
  assert.equal(order.snapshot(stamp(2)), false);
  assert.ok(order.snapshot(stamp(4)));
  assert.equal(order.mutation(stamp(3)), false);
});

test('a restarted service can reset its version and late messages from the old service stay retired', () => {
  const order = createStateOrder();
  assert.ok(order.mutation(stamp(20)));
  assert.equal(order.snapshot(stamp(19)), false);
  assert.ok(order.snapshot(stamp(0,'relay-b')));
  assert.equal(order.snapshot(stamp(22)), false);
  assert.equal(order.mutation(stamp(25)), false);
  assert.ok(order.mutation(stamp(1,'relay-b')));
});
