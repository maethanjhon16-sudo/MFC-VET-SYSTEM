import 'dotenv/config';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import { createLibpqEnvironment, parseNeonConnectionString } from './neonBackupTools.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const backupDirectory = path.join(projectRoot, 'backups');

function runTool(command, args, environment, options = {}) {
  const result = spawnSync(command, args, {
    env: environment,
    stdio: options.stdio ?? 'inherit',
    windowsHide: true,
  });
  if (result.error?.code === 'ENOENT') {
    throw new Error(`Could not find ${command}. Install PostgreSQL client tools and ensure ${command} is on PATH.`);
  }
  if (result.error) throw new Error(`Could not start ${command}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status ?? 'unknown'}.`);
  return result;
}

async function sha256(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function main() {
  const filename = process.argv[2];
  if (!filename || path.basename(filename) !== filename || !/^neon-backup-[\wTZ-]+\.dump$/.test(filename)) {
    throw new Error('Usage: npm run db:restore-neon -- neon-backup-<timestamp>.dump');
  }
  const connectionString = process.env.RESTORE_DATABASE_URL;
  if (!connectionString) {
    throw new Error('Set RESTORE_DATABASE_URL to a direct Neon connection string for an isolated, empty restore target.');
  }
  const sourceConnectionString = process.env.BACKUP_DATABASE_URL || process.env.DATABASE_URL;
  if (!sourceConnectionString) {
    throw new Error('Set BACKUP_DATABASE_URL to the source project so the restore target can be checked against it.');
  }
  const source = parseNeonConnectionString(sourceConnectionString, 'BACKUP_DATABASE_URL');
  const { environment, connection } = createLibpqEnvironment(connectionString, 'RESTORE_DATABASE_URL');
  if (source.host === connection.host) {
    throw new Error('Restore target must be a different Neon branch or project from the source.');
  }
  const archivePath = path.join(backupDirectory, filename);
  const checksumPath = `${archivePath}.sha256`;

  await access(archivePath);
  await access(checksumPath);
  const checksumContent = await readFile(checksumPath, 'utf8');
  const expectedChecksum = /^([a-f0-9]{64})\s{2}(.+)\s*$/.exec(checksumContent);
  if (!expectedChecksum || expectedChecksum[2] !== filename) {
    throw new Error('The backup checksum file is missing, malformed, or does not match the archive name.');
  }
  const actualChecksum = await sha256(archivePath);
  if (actualChecksum !== expectedChecksum[1]) {
    throw new Error('Backup checksum verification failed. Do not restore this archive.');
  }

  runTool('pg_restore', ['--version'], environment, { stdio: 'ignore' });
  runTool('pg_restore', ['--list', archivePath], environment, { stdio: 'ignore' });

  if (!stdin.isTTY) {
    throw new Error('Restore requires an interactive confirmation. Run it from a terminal.');
  }
  console.log(`Target: ${connection.host} / database ${connection.database}`);
  console.log('Use only a newly created, empty database on an isolated Neon branch or project. Never point this at production.');
  const prompt = createInterface({ input: stdin, output: stdout });
  let confirmation;
  try {
    confirmation = await prompt.question(`Type RESTORE ${connection.database} to continue: `);
  } finally {
    prompt.close();
  }
  if (confirmation !== `RESTORE ${connection.database}`) {
    throw new Error('Restore cancelled; no database changes were made.');
  }

  runTool('pg_restore', [
    '--verbose',
    '--exit-on-error',
    '--single-transaction',
    '--no-owner',
    '--no-acl',
    `--dbname=${connection.database}`,
    archivePath,
  ], environment);
  console.log('Restore transaction completed. Verify the restored data in the isolated Neon target before any cutover.');
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Neon restore failed.');
  process.exitCode = 1;
}
