import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { APP_NAME } from '@ensem/shared';

describe('scaffold', () => {
  it('resolves the shared workspace package', () => {
    expect(APP_NAME).toBe('Ensem');
  });

  it('has the built-in node:sqlite driver', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('create table t (a integer)');
    db.prepare('insert into t (a) values (?)').run(1);
    expect(db.prepare('select count(*) as n from t').get()).toEqual({ n: 1 });
    db.close();
  });
});
