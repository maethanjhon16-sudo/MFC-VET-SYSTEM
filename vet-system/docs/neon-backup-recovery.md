# Neon backup and recovery runbook

This runbook assumes the Neon **Free** plan currently used for this project. Check the
[current plan limits](https://neon.com/docs/introduction/plans) before relying on them; plans
and prices can change.

## What Free includes

- **Instant restore (point-in-time recovery):** restore a branch to a point within the last
  6 hours, subject to the 1 GB history cap. This is the fastest option for a recent bad write
  or migration, but it does not replace a separately stored backup.
- **Manual snapshots:** one manual snapshot per project. Snapshot storage is billed separately
  (currently $0.09/GB-month), so check the Neon usage page before creating one.
- **No scheduled Neon backup snapshots** on Free.
- **Logical export:** `pg_dump` works on any plan and creates a portable archive you control.
  It uses project egress (Free currently includes 5 GB per project per month).

Neon's instant restore and snapshots stay inside Neon. Keep periodic `pg_dump` files outside
the repository and outside Neon for an independent recovery copy.

## Prepare local tools and credentials

1. Install the PostgreSQL client tools for the same major PostgreSQL version as the Neon
   database. On Windows, install PostgreSQL from
   [postgresql.org](https://www.postgresql.org/download/windows/), making sure `pg_dump`,
   `pg_restore`, and `psql` are available in PowerShell's `PATH`.
2. In Neon Console, use **Connect** and turn **Connection pooling** off. Use the direct
   connection string for the production database as `BACKUP_DATABASE_URL`; pooled endpoints
   are rejected by the backup script.
3. Keep that value only in the local, git-ignored `.env` file. Set `RESTORE_DATABASE_URL` only
   when doing a drill, and point it at a different Neon branch or project. Do not put either
   value in Render frontend variables, a committed file, a ticket, or chat.
4. Confirm the local backup folder is ignored by Git (`backups/`). Database archives contain
   client personal data, clinical records, password hashes, and session-related data. Protect
   the files with encrypted storage and limit who can access them.

The scripts pass connection details to PostgreSQL tools through process environment variables;
they do not put the password-bearing URL on the command line or print it.

## Make and verify an independent backup

From the project directory:

```powershell
npm run db:backup-neon
```

The command writes `backups/neon-backup-<UTC timestamp>.dump` and a matching `.sha256` file.
It uses PostgreSQL's custom archive format, validates the archive with `pg_restore --list`,
and prints a SHA-256 digest. It refuses pooled/non-Neon endpoints and will not overwrite a
same-named archive.

Copy **both** files to encrypted storage separate from this computer/repository. Keep more
than one dated copy when possible, and periodically confirm that the copies are still present
and readable. Free does not provide Neon backup schedules, so choose a recurring reminder or
an independently secured backup process that fits the clinic's data-retention policy.

## Test a restore without changing production

Perform this drill before relying on the backup. It creates a separate Neon branch/database and
does not repoint Render or overwrite the production branch.

1. Create a temporary Neon branch for the drill. Restrict access to it because a branch starts
   with a copy-on-write view of its parent data. Alternatively, use an isolated test project.
2. In the drill branch, create a **new empty database** such as `restore_drill`. In Neon Console,
   get its direct, unpooled connection string and set it as `RESTORE_DATABASE_URL` in local
   `.env`. Keep `BACKUP_DATABASE_URL` set to the source project's direct endpoint.
3. Make a fresh backup using the command above and note the generated `.dump` filename.
4. Restore the archive into the new database:

   ```powershell
   npm run db:restore-neon -- neon-backup-<UTC timestamp>.dump
   ```

   Check the filename against the backup in `backups/`. The command verifies its checksum and
   archive, displays the target host/database, and requires you to type `RESTORE restore_drill`.
   It also refuses a target on the same Neon branch endpoint as the source. Restore runs in a
   single transaction, stops on the first error, and does not issue a `--clean`/drop operation.
   The target must still be a new empty database; do not use production as a test target.
5. In Neon SQL Editor, select the drill branch and `restore_drill` database. Confirm the expected
   tables and compare row counts with the source. This query checks counts without displaying
   personal records:

   ```sql
   SELECT 'users' AS table_name, count(*) FROM users
   UNION ALL SELECT 'pets', count(*) FROM pets
   UNION ALL SELECT 'appointments', count(*) FROM appointments
   UNION ALL SELECT 'clinical_records', count(*) FROM clinical_records
   ORDER BY table_name;
   ```

   Check additional tables if the clinic has data in them. A successful command alone is not
   enough: verify representative records through authorized application workflows on the drill
   target, and confirm the Render service still points at production.
6. After verification, delete the temporary branch/database in Neon Console and remove the test
   `.env` restore target. Keep or securely delete the local archive according to the retention
   policy.

The restore script refuses to run non-interactively and requires a different direct Neon
endpoint from the source. It restores into the database named by `RESTORE_DATABASE_URL`; the
target must be empty. It uses `--no-owner` and `--no-acl` so restored objects are owned by the
target role rather than requiring source-project role grants.

## Recover from a recent production mistake

For an accidental change discovered within the Free history window, use Neon's
[Backup & Restore](https://neon.com/docs/postgres/backup-restore/branch-restore) in Console:

1. Open the production branch's **Postgres database → Backup & Restore** page.
2. Select **Restore from history** and choose a time just before the bad change. Preview/query
   the historical data first if available.
3. Review the confirmation carefully. Restoring overwrites **all database data and schema on
   the branch** after the selected time and briefly interrupts connections. Neon automatically
   preserves the pre-restore branch state so you can undo the restore.
4. Restore only after the clinic owner/admin approves the recovery point. Verify the app and data
   after connections resume.

Do not use point-in-time restore for an old incident outside the history window. Restore a
verified `pg_dump` archive to a new Neon project/branch first, validate it, and plan any
production cutover separately. A database restore does not restore files kept outside Postgres.

## Project commands and references

- `npm run db:backup-neon` — export and verify a local custom-format archive.
- `npm run db:restore-neon -- <archive filename>` — verify and restore into a separate Neon
  database after interactive confirmation.
- [Neon backup strategies and plan limits](https://neon.com/docs/postgres/backup-restore/backups)
- [Neon pg_dump / pg_restore guide](https://neon.com/docs/manage/backup-pg-dump)
- [Neon instant restore guide](https://neon.com/docs/postgres/backup-restore/branch-restore)
