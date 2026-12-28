import dotenv from 'dotenv';
import { randomUUID } from 'node:crypto';
import { hashPassword } from '../server/passwords.js';
import { RESETTABLE_ROLES } from '../server/passwordReset.js';

const email = process.argv[2]?.trim().toLowerCase();
const password = process.env.USER_RESET_PASSWORD;
dotenv.config();
if (password === undefined) delete process.env.USER_RESET_PASSWORD;
const { pool, ensureSchema } = await import('../server/database.js');
let exitCode = 0;

if (!pool) {
  console.error('Set DATABASE_URL before resetting a user password.');
  exitCode = 1;
} else if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Usage: npm run db:reset-user-password -- user@example.com');
  exitCode = 1;
} else if (
  typeof password !== 'string'
  || password.length < 12
  || Buffer.byteLength(password, 'utf8') > 128
) {
  console.error('Set USER_RESET_PASSWORD to a unique password of at least 12 characters and no more than 128 bytes.');
  exitCode = 1;
}

if (exitCode === 0) {
  let client;
  try {
    await ensureSchema();
    const passwordHash = await hashPassword(password);
    client = await pool.connect();
    await client.query('BEGIN');
    const request = await client.query(
      `SELECT r.id, r.user_id, u.full_name
       FROM password_reset_requests r
       JOIN users u ON u.id = r.user_id
       WHERE u.email = $1 AND u.role = ANY($2) AND u.status = 'active'
         AND r.status = 'approved'
       FOR UPDATE OF r, u`,
      [email, RESETTABLE_ROLES],
    );
    if (!request.rowCount) {
      await client.query('ROLLBACK');
      console.error('No approved password reset request was found for that active account. No changes were made.');
      exitCode = 1;
    } else {
      const { id: requestId, user_id: userId, full_name: fullName } = request.rows[0];
      await client.query(
        'UPDATE users SET password_hash = $1 WHERE id = $2',
        [passwordHash, userId],
      );
      await client.query('DELETE FROM auth_sessions WHERE user_id = $1', [userId]);
      await client.query(
        `UPDATE password_reset_tokens
         SET used_at = now()
         WHERE user_id = $1 AND used_at IS NULL`,
        [userId],
      );
      await client.query(
        `UPDATE password_reset_requests
         SET status = 'completed', completed_at = now()
         WHERE id = $1`,
        [requestId],
      );
      await client.query(
        `INSERT INTO activity_events (
           id, actor_id, actor_name, actor_role, event_type, title, detail,
           entity_type, entity_id, admin_read_at
         ) VALUES ($1, NULL, 'Clinic system', 'system', 'password_reset_completed',
                   'Password reset completed', $2, 'account', $3, now())`,
        [randomUUID(), `Administrator manually reset ${fullName}’s password.`, userId],
      );
      await client.query('COMMIT');
      console.log('Password updated. Existing sessions were signed out and the approved request was completed.');
    }
  } catch (error) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('The password reset transaction could not be rolled back.', {
          code: rollbackError?.code ?? 'ROLLBACK_FAILED',
        });
      }
    }
    console.error('Could not reset the user password.', {
      code: error?.code ?? 'RESET_FAILED',
    });
    exitCode = 1;
  } finally {
    client?.release();
  }
}

if (pool) await pool.end();
process.exitCode = exitCode;
