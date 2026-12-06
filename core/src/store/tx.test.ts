import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { inImmediateTx } from './tx.ts';

it('rolls back a failed nested write even when the outer transaction handles the error', () => {
  using db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE fixture (value INTEGER)');
  inImmediateTx(db, () => {
    db.exec('INSERT INTO fixture VALUES (1)');
    expect(() => inImmediateTx(db, () => {
      db.exec('INSERT INTO fixture VALUES (2)');
      throw new Error('fixture');
    })).toThrow('fixture');
    inImmediateTx(db, () => db.exec('INSERT INTO fixture VALUES (3)'));
  });
  expect(db.prepare('SELECT value FROM fixture ORDER BY value').all()).toEqual([{ value: 1 }, { value: 3 }]);
});

it('rejects an async transaction callback before invoking it', async () => {
  using db = new DatabaseSync(':memory:');
  let invoked = false;
  const callback = async () => {
    await Promise.resolve();
    invoked = true;
  };
  // Exercise the runtime guard used by JavaScript consumers.
  expect(() => inImmediateTx(db, callback as unknown as () => void)).toThrow(/synchronous/);
  await Promise.resolve();
  expect(invoked).toBe(false);
});
