import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { openDrawInbox } from '../draw-inbox.mjs';

test('100 durable identities survive lost receipts, ambiguous provider errors and interrupted dispatch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'draw-inbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const draw = async ({ history: { id } }, beforeProvider) => {
    beforeProvider();
    calls.push(id);
    if (id === '2') throw Error('provider disconnected after submission');
    return { history: { id } };
  };
  const open = () => openDrawInbox(dir, draw, async id => id === '0');
  let inbox = open();
  t.after(() => inbox.close());
  const batch = Array.from({ length: 100 }, (_, i) => ({ history: { id: String(i) }, input: { scene: 'fixture' } }));
  for (const data of batch) { inbox.enqueue(data); inbox.enqueue(data); }
  assert.equal(inbox.waiting(), 100);
  assert.throws(() => inbox.enqueue({history: {id:'1'}, input: {scene:'changed'}}), /ID/);
  inbox.close();
  const disk = new DatabaseSync(join(dir, 'risu-draws.sqlite'));
  disk.exec("UPDATE draws SET state='running' WHERE id IN ('0','1')");
  disk.exec("UPDATE draws SET state='dispatching' WHERE id='3'");
  disk.close();
  inbox = open();
  const ids = batch.map(data => data.history.id);
  for (let n=0; n<100 && inbox.completed(ids).length < 100; n++) await wait(50);
  const results = inbox.completed(ids);
  assert.equal(results.length, 100);
  assert.deepEqual(results.slice(0, 3).map(row => row.state), ['done','uncertain','error']);
  assert.equal(calls.length, 98);
  for (const data of batch) inbox.enqueue(data);
  assert.equal(inbox.waiting(), 0);
  assert.deepEqual(inbox.completed(ids), results);
});
