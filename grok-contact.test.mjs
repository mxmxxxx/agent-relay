import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {challenge,contactPage,contactState,confirmContact} from './grok-contact.mjs';
test('Grok contact needs a current challenge and the exact returned receipt',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-contact-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const n=challenge(root);
  assert.equal(challenge(root),n);assert.equal(contactState(root).verifiedAt,null);
  assert.throws(()=>contactPage(root,'x'));
  const receipt=contactPage(root,n);
  assert.equal(receipt.card,'DEMO-01');assert.equal(contactState(root).verifiedAt,null);
  assert.throws(()=>confirmContact(root,n,'GR-0000000000000000'));
  assert.ok(confirmContact(root,n,receipt.receipt).verifiedAt);
  assert.notEqual(challenge(root),n);assert.throws(()=>contactPage(root,n));
});
