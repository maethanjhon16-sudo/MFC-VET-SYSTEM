import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibpqEnvironment, parseNeonConnectionString } from './neonBackupTools.mjs';

const directUrl = 'postgresql://backup%40role:p%40ss%3Aword@ep-example.us-east-2.aws.neon.tech:5433/neondb?sslmode=require&channel_binding=require';

test('parses a direct Neon URL and decodes connection credentials', () => {
  assert.deepEqual(parseNeonConnectionString(directUrl, 'BACKUP_DATABASE_URL'), {
    host: 'ep-example.us-east-2.aws.neon.tech',
    port: '5433',
    database: 'neondb',
    username: 'backup@role',
    password: 'p@ss:word',
    channelBinding: 'require',
  });
});

test('rejects pooled and non-Neon endpoints for pg_dump and pg_restore', () => {
  assert.throws(
    () => parseNeonConnectionString(
      'postgresql://user:pass@ep-example-pooler.us-east-2.aws.neon.tech/neondb',
      'BACKUP_DATABASE_URL',
    ),
    /direct, unpooled Neon hostname/,
  );
  assert.throws(
    () => parseNeonConnectionString('postgresql://user:pass@db.example.com/neondb', 'RESTORE_DATABASE_URL'),
    /direct, unpooled Neon hostname/,
  );
});

test('requires a database, username, and password and does not echo connection values', () => {
  assert.throws(
    () => parseNeonConnectionString('postgresql://user@ep-example.us-east-2.aws.neon.tech/neondb', 'BACKUP_DATABASE_URL'),
    /database name, username, and password/,
  );
  assert.throws(
    () => parseNeonConnectionString('not-a-url-with-secret', 'BACKUP_DATABASE_URL'),
    (error) => {
      assert.match(error.message, /valid PostgreSQL connection string/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    },
  );
});

test('passes credentials to libpq through environment variables, not the database URL', () => {
  const { connection, environment } = createLibpqEnvironment(directUrl, 'BACKUP_DATABASE_URL', {
    PATH: 'test-path',
    BACKUP_DATABASE_URL: directUrl,
    DATABASE_URL: directUrl,
    USER_RESET_PASSWORD: 'do-not-inherit',
  });

  assert.equal(connection.database, 'neondb');
  assert.equal(environment.PGPASSWORD, 'p@ss:word');
  assert.equal(environment.PGSSLMODE, 'require');
  assert.equal(environment.PGCHANNELBINDING, 'require');
  assert.equal(environment.PGHOST, connection.host);
  assert.equal(environment.DATABASE_URL, undefined);
  assert.equal(environment.BACKUP_DATABASE_URL, undefined);
  assert.equal(environment.USER_RESET_PASSWORD, undefined);
  assert.equal(environment.PATH, 'test-path');
});
