import 'dotenv/config';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLibpqEnvironment } from './neonBackupTools.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const backupDirectory = path.join(projectRoot, 'backups');
const connectionString = process.env.BACKUP_DATABASE_URL || process.env.DATABASE_URL;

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
  if (!connectionString) {
    throw new Error('Set BACKUP_DATABASE_URL to a direct Neon connection string in your local .env file.');
  }
  const { environment } = createLibpqEnvironment(connectionString, 'BACKUP_DATABASE_URL');
  const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const filename = `neon-backup-${timestamp}.dump`;
  const backupPath = path.join(backupDirectory, filename);
  const checksumPath = `${backupPath}.sha256`;

  await mkdir(backupDirectory, { recursive: true });
  for (const existingPath of [backupPath, checksumPath]) {
    try {
      await access(existingPath);
      throw new Error(`Refusing to overwrite an existing backup file: ${path.basename(existingPath)}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  runTool('pg_dump', ['--version'], environment, { stdio: 'ignore' });

  try {
    runTool('pg_dump', ['--format=custom', '--verbose', `--file=${backupPath}`], environment);
    const backupInfo = await stat(backupPath);
    if (!backupInfo.isFile() || backupInfo.size === 0) {
      throw new Error('pg_dump did not create a non-empty backup archive.');
    }

    runTool('pg_restore', ['--list', backupPath], environment, { stdio: 'ignore' });
    const checksum = await sha256(backupPath);
    await writeFile(checksumPath, `${checksum}  ${filename}\n`, { flag: 'wx' });
    console.log(`Backup verified: backups/${filename}`);
    console.log(`SHA-256: ${checksum}`);
    console.log('Keep the dump and checksum together in encrypted storage outside this repository.');
  } catch (error) {
    await unlink(backupPath).catch((cleanupError) => {
      if (cleanupError.code !== 'ENOENT') {
        console.error('Could not remove the incomplete backup archive.', { code: cleanupError.code ?? 'CLEANUP_FAILED' });
      }
    });
    await unlink(checksumPath).catch((cleanupError) => {
      if (cleanupError.code !== 'ENOENT') {
        console.error('Could not remove the incomplete checksum file.', { code: cleanupError.code ?? 'CLEANUP_FAILED' });
      }
    });
    throw error;
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Neon backup failed.');
  process.exitCode = 1;
}
