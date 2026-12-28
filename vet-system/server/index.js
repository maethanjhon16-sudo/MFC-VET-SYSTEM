import 'dotenv/config';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { databaseTargetFingerprint, ensureSchema, pool } from './database.js';
import { hashPassword, verifyPassword } from './passwords.js';
import {
  appointmentServices,
  availableAppointmentTimes,
  canRequestAppointmentChange,
  canCompleteAppointment,
  isValidAppointmentTime,
  isWithinDoctorAvailability,
} from './appointmentRules.js';
import { canTransitionOrderStatus, getInventoryShortages } from './orderRules.js';
import { expirePendingOrders } from './orderExpiration.js';
import { productCatalog } from './productCatalog.js';
import {
  EMAIL_VERIFICATION_TTL_MS,
  RESETTABLE_ROLES,
  createResetToken,
  isWellFormedResetToken,
  passwordProblem,
} from './passwordReset.js';
import {
  passwordResetEmail,
  sendResendEmail,
  verificationEmail,
} from './email.js';

const app = express();
const isProduction = process.env.NODE_ENV === 'production';
const cookieName = isProduction ? '__Host-mfc_session' : 'mfc_session';
const sessionLifetime = {
  regular: 12 * 60 * 60 * 1000,
  remembered: 30 * 24 * 60 * 60 * 1000,
};
const frontendDirectory = fileURLToPath(new URL('../dist/', import.meta.url));

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
    },
  },
}));
app.use(express.json({ limit: '16kb' }));

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many sign-in attempts. Please wait and try again.' },
});
const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many registration attempts. Please try again later.' },
});
const appointmentLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many appointment requests. Please try again later.' },
});
const passwordResetRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many password reset requests. Please try again later.' },
});
const passwordResetConfirmLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait and try again.' },
});
const emailVerificationRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many email verification requests. Please try again later.' },
});
function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

let orderExpiryTimer = null;
let orderExpiryScheduleRequest = 0;
let orderExpiryTimerGeneration = 0;
const ORDER_EXPIRY_RETRY_DELAY_MS = 15_000;

async function scheduleNextPendingOrderExpiry(minimumDelay = 0) {
  if (!pool) return;
  const requestGeneration = ++orderExpiryScheduleRequest;
  const result = await pool.query(
    `SELECT MIN(created_at + interval '48 hours') AS "nextExpiryAt"
     FROM orders
     WHERE status = 'pending'`,
  );
  if (requestGeneration !== orderExpiryScheduleRequest) return;
  const timerGeneration = ++orderExpiryTimerGeneration;
  if (orderExpiryTimer) clearTimeout(orderExpiryTimer);
  orderExpiryTimer = null;

  const nextExpiryAt = result.rows[0]?.nextExpiryAt;
  if (!nextExpiryAt) return;

  const delay = Math.max(minimumDelay, new Date(nextExpiryAt).getTime() - Date.now());
  orderExpiryTimer = setTimeout(() => {
    if (timerGeneration !== orderExpiryTimerGeneration) return;
    orderExpiryTimer = null;
    void processExpiredPendingOrders()
      .then((count) => {
        if (count > 0) console.info(`Automatically expired ${count} pending order(s).`);
      })
      .catch((error) => {
        console.error('Pending order expiry failed.', { code: error.code ?? 'INTERNAL_ERROR' });
      });
  }, delay);
  orderExpiryTimer.unref();
}

function refreshPendingOrderExpirySchedule(minimumDelay = 0) {
  void scheduleNextPendingOrderExpiry(minimumDelay).catch((error) => {
    console.error('Pending order expiry scheduling failed.', { code: error.code ?? 'INTERNAL_ERROR' });
  });
}

async function processExpiredPendingOrders() {
  if (!pool) return 0;
  await ensureSchema();
  const count = await expirePendingOrders(pool);
  if (count > 0 || !orderExpiryTimer) {
    refreshPendingOrderExpirySchedule(count === 0 ? ORDER_EXPIRY_RETRY_DELAY_MS : 0);
  }
  return count;
}

function cookieOptions() {
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'strict',
    path: '/',
  };
}

function readCookie(req, name) {
  const cookies = req.headers.cookie?.split(';') ?? [];
  for (const cookie of cookies) {
    const separator = cookie.indexOf('=');
    if (separator < 0 || cookie.slice(0, separator).trim() !== name) continue;
    const value = cookie.slice(separator + 1).trim();
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
  }
  return null;
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function safeUser(row) {
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    role: row.role,
    emailVerified: Boolean(row.email_verified_at),
  };
}

function appPublicUrl(req) {
  const configured = process.env.APP_PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

async function createEmailVerification(client, userId) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS);
  await client.query(
    'UPDATE email_verification_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
    [userId],
  );
  await client.query(
    `INSERT INTO email_verification_tokens (token_hash, user_id, expires_at)
     VALUES ($1, $2, $3)`,
    [hashToken(token), userId, expiresAt],
  );
  return { token, expiresAt };
}

function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function validEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validText(value, maxLength = 160) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength;
}

function manilaToday() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function validateSignup(body) {
  const errors = [];
  if (!validText(body.fullName, 120)) errors.push('Enter your full name.');
  if (!validEmail(normalizeEmail(body.email))) errors.push('Enter a valid email address.');
  if (!validText(body.phone, 32)) errors.push('Enter a valid contact number.');
  if (typeof body.password !== 'string' || body.password.length < 8 || Buffer.byteLength(body.password, 'utf8') > 128) {
    errors.push('Password must be at least 8 characters and no more than 128 bytes.');
  }
  if (body.acceptedTerms !== true) errors.push('Accept the Terms of Service and Privacy Policy to continue.');

  if (body.role === 'owner') {
    for (const key of ['province', 'city', 'barangay']) {
      if (!validText(body[key], 120)) errors.push('Complete your address details.');
    }
  } else if (body.role === 'doctor') {
    if (!validText(body.prcLicense, 40)) errors.push('Enter your PRC license number.');
    if (!validText(body.specialization, 120)) errors.push('Choose your specialization.');
  } else {
    errors.push('This account type cannot be registered here.');
  }
  return errors;
}

function allowedOrigins(req) {
  const origins = new Set([
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:3001',
    'http://127.0.0.1:3001',
  ]);
  if (process.env.RENDER_EXTERNAL_URL) {
    try {
      origins.add(new URL(process.env.RENDER_EXTERNAL_URL).origin);
    } catch {
      throw new Error('RENDER_EXTERNAL_URL is not a valid URL.');
    }
  }
  if (isProduction && req.get('host')) {
    const protocol = req.get('x-forwarded-proto')?.split(',')[0].trim();
    if (protocol === 'https') origins.add(`https://${req.get('host')}`);
  }
  if (process.env.NODE_ENV !== 'production' && req.get('host')) {
    origins.add(`http://${req.get('host')}`);
  }
  return origins;
}

function requireSameOrigin(req, res, next) {
  const origin = req.get('origin');
  if (!origin || !allowedOrigins(req).has(origin)) {
    return res.status(403).json({ error: 'Request origin was not allowed.' });
  }
  return next();
}

function requireRoles(...roles) {
  return (req, res, next) => asyncRoute(async (request, response) => {
    await ensureSchema();
    const user = await findSessionUser(request);
    if (!user) return response.status(401).json({ error: 'Sign in to continue.' });
    if (!roles.includes(user.role)) return response.status(403).json({ error: 'You do not have access to this resource.' });
    request.user = user;
    return next();
  })(req, res, next);
}

const requireAdministrator = requireRoles('admin');
const requireOwner = requireRoles('owner');
const requireClinicalStaff = requireRoles('doctor', 'admin');

async function staffPetAccess(req, petId) {
  const result = await pool.query(
    `SELECT p.id, p.owner_id, p.name
     FROM pets p
     WHERE p.id = $1
       AND ($2 = 'admin' OR EXISTS (
         SELECT 1 FROM appointments a
         WHERE a.pet_id = p.id AND a.doctor_id = $3
           AND a.status IN ('pending', 'confirmed', 'completed')
       ) OR EXISTS (
         SELECT 1 FROM doctor_conversations c
         WHERE c.pet_id = p.id AND c.owner_id = p.owner_id AND c.doctor_id = $3
       ))`,
    [petId, req.user.role, req.user.id],
  );
  return result.rows[0] ?? null;
}

function validDateOnly(value) {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

async function doctorIsAvailable(doctorId, scheduledAt, durationMinutes, database = pool) {
  const date = new Date(scheduledAt);
  const weekdayName = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Manila',
    weekday: 'short',
  }).format(date);
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayName);
  const result = await database.query(
    `SELECT weekday, is_available, starts_at, ends_at
     FROM doctor_availability WHERE doctor_id = $1 AND weekday = $2`,
    [doctorId, weekday],
  );
  const availability = result.rows[0] ?? {
    weekday,
    is_available: weekday >= 1 && weekday <= 6,
    starts_at: '08:00',
    ends_at: '18:00',
  };
  return isWithinDoctorAvailability(date.toISOString(), durationMinutes, availability);
}

async function findBookableDoctor(client, scheduledAt, durationMinutes, preferredDoctorId) {
  const date = new Date(scheduledAt);
  const weekdayName = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Manila',
    weekday: 'short',
  }).format(date);
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayName);
  const result = await client.query(
    `SELECT u.id, COALESCE(a.weekday, $1)::smallint AS weekday,
            COALESCE(a.is_available, $1 BETWEEN 1 AND 6) AS is_available,
            COALESCE(a.starts_at, '08:00'::time) AS starts_at,
            COALESCE(a.ends_at, '18:00'::time) AS ends_at
     FROM users u
     LEFT JOIN doctor_availability a ON a.doctor_id = u.id AND a.weekday = $1
     WHERE u.role = 'doctor' AND u.status = 'active'
       AND ($2::text IS NULL OR u.id = $2)
     ORDER BY u.full_name, u.id`,
    [weekday, preferredDoctorId],
  );

  for (const candidate of result.rows) {
    if (!isWithinDoctorAvailability(date.toISOString(), durationMinutes, candidate)) continue;

    await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [candidate.id]);
    const conflict = await client.query(
      `SELECT id FROM appointments
       WHERE doctor_id = $1 AND status IN ('pending', 'confirmed')
         AND scheduled_at < $2::timestamptz + ($3::integer * interval '1 minute')
         AND scheduled_at + (duration_minutes * interval '1 minute') > $2::timestamptz
       LIMIT 1`,
      [candidate.id, date.toISOString(), durationMinutes],
    );
    if (!conflict.rowCount) return candidate.id;
  }

  return null;
}

function appointmentDto(row) {
  const service = appointmentServices.get(row.service_id);
  return {
    id: row.id,
    petId: row.pet_id ?? null,
    petName: row.pet_name,
    petSpecies: row.pet_species ?? null,
    petBreed: row.pet_breed ?? null,
    serviceId: row.service_id,
    serviceName: service?.name ?? row.service_id,
    doctorId: row.doctor_id,
    doctorName: row.doctor_name ?? null,
    ownerName: row.owner_name ?? null,
    ownerEmail: row.owner_email ?? null,
    ownerPhone: row.owner_phone ?? null,
    scheduledAt: row.scheduled_at,
    notes: row.notes,
    status: row.status,
    createdAt: row.created_at,
    requestSource: row.request_source ?? 'owner',
    pendingChangeRequest: row.change_request_id ? {
      id: row.change_request_id,
      type: row.change_request_type,
      requestedScheduledAt: row.change_request_scheduled_at,
      reason: row.change_request_reason,
      createdAt: row.change_request_created_at,
    } : null,
  };
}

async function insertAppointmentChangeActivity(client, {
  actorId,
  appointmentId,
  recipientOwnerId = null,
  eventType,
  title,
  detail,
}) {
  const result = await client.query(
    `INSERT INTO activity_events (
       id, actor_id, actor_name, actor_role, recipient_owner_id,
       event_type, title, detail, entity_type, entity_id
     )
     SELECT $1, u.id, u.full_name, u.role, $2, $3, $4, $5, 'appointment', $6
     FROM users u
     WHERE u.id = $7`,
    [randomUUID(), recipientOwnerId, eventType, title, detail, appointmentId, actorId],
  );
  if (!result.rowCount) throw new Error('The appointment activity could not be recorded.');
}

function activityEventDto(row) {
  return {
    id: row.id,
    actorName: row.actor_name,
    actorRole: row.actor_role,
    eventType: row.event_type,
    title: row.title,
    detail: row.detail,
    entityType: row.entity_type,
    entityId: row.entity_id,
    createdAt: row.created_at,
    readAt: row.read_at,
  };
}

async function createSession(client, userId, remember) {
  const token = randomBytes(32).toString('base64url');
  const lifetime = remember ? sessionLifetime.remembered : sessionLifetime.regular;
  const expiresAt = new Date(Date.now() + lifetime);
  await client.query(
    'INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
    [hashToken(token), userId, expiresAt],
  );
  return { token, expiresAt, remember };
}

function setSessionCookie(res, session) {
  res.cookie(cookieName, session.token, {
    ...cookieOptions(),
    ...(session.remember ? { expires: session.expiresAt } : {}),
  });
}

async function findSessionUser(req) {
  const token = readCookie(req, cookieName);
  if (!token) return null;
  const result = await pool.query(
    `SELECT u.id, u.full_name, u.email, u.role, u.status, u.email_verified_at
     FROM auth_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  const row = result.rows[0];
  if (!row || row.status !== 'active') return null;
  return row;
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, databaseConfigured: Boolean(pool) });
});

app.get('/api/auth/me', asyncRoute(async (req, res) => {
  await ensureSchema();
  const row = await findSessionUser(req);
  res.json({ user: row ? safeUser(row) : null });
}));

app.post('/api/auth/register', requireSameOrigin, registrationLimiter, asyncRoute(async (req, res) => {
  await ensureSchema();
  const errors = validateSignup(req.body ?? {});
  if (errors.length) return res.status(400).json({ error: errors[0] });

  const { role, password } = req.body;
  const email = normalizeEmail(req.body.email);
  const passwordHash = await hashPassword(password);
  const user = {
    id: randomUUID(),
    fullName: req.body.fullName.trim(),
    email,
    phone: req.body.phone.trim(),
    role,
    status: role === 'doctor' ? 'pending' : 'active',
    passwordHash,
    province: role === 'owner' ? req.body.province.trim() : null,
    city: role === 'owner' ? req.body.city.trim() : null,
    barangay: role === 'owner' ? req.body.barangay.trim() : null,
    prcLicense: role === 'doctor' ? req.body.prcLicense.trim() : null,
    specialization: role === 'doctor' ? req.body.specialization.trim() : null,
  };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO users (
        id, full_name, email, phone, role, status, password_hash,
        province, city, barangay, prc_license, specialization, accepted_terms_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())`,
      [
        user.id, user.fullName, user.email, user.phone, user.role, user.status, user.passwordHash,
        user.province, user.city, user.barangay, user.prcLicense, user.specialization,
      ],
    );
    const verification = await createEmailVerification(client, user.id);
    if (role === 'owner') {
      await client.query('COMMIT');
      try {
        await sendResendEmail({
          to: user.email,
          ...verificationEmail({
            name: user.fullName,
            verificationUrl: `${appPublicUrl(req)}/#verify-email=${verification.token}`,
          }),
        });
      } catch (emailError) {
        console.error('Registration verification email could not be sent.', {
          code: emailError.code ?? 'EMAIL_DELIVERY_FAILED',
        });
      }
      return res.status(201).json({ emailVerificationRequired: true });
    }
    await client.query('COMMIT');
    try {
      await sendResendEmail({
        to: user.email,
        ...verificationEmail({
          name: user.fullName,
          verificationUrl: `${appPublicUrl(req)}/#verify-email=${verification.token}`,
        }),
      });
    } catch (emailError) {
      console.error('Doctor verification email could not be sent.', {
        code: emailError.code ?? 'EMAIL_DELIVERY_FAILED',
      });
    }
    return res.status(201).json({ pendingApproval: true, emailVerificationRequired: true });
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') {
      return res.status(409).json({ error: 'An account with these details already exists.' });
    }
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/auth/login', requireSameOrigin, loginLimiter, asyncRoute(async (req, res) => {
  await ensureSchema();
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;
  const role = req.body?.role;
  if (
    !validEmail(email)
    || typeof password !== 'string'
    || password.length === 0
    || Buffer.byteLength(password, 'utf8') > 128
    || !['owner', 'doctor', 'admin'].includes(role)
  ) {
    return res.status(400).json({ error: 'Enter your email and password.' });
  }
  const result = await pool.query(
    'SELECT id, full_name, email, role, status, email_verified_at, password_hash FROM users WHERE email = $1',
    [email],
  );
  const user = result.rows[0];
  const passwordMatches = user
    ? await verifyPassword(password, user.password_hash)
    : await verifyPassword(password, 'AAAAAAAAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  if (!user || !passwordMatches || user.role !== role) {
    const reason = !user
      ? 'account_not_found'
      : user.role !== role
        ? 'role_mismatch'
        : 'password_mismatch';
    console.warn('Login rejected.', { reason, requestedRole: role, databaseTarget: databaseTargetFingerprint });
    return res.status(401).json({ error: 'Email or password is incorrect.' });
  }
  if (user.status === 'pending') {
    return res.status(403).json({ error: 'Your doctor application is awaiting clinic approval.' });
  }
  if (user.status !== 'active') {
    return res.status(403).json({ error: 'This account is currently unavailable. Contact the clinic administrator.' });
  }
  if (!user.email_verified_at) {
    return res.status(403).json({ error: 'Verify your email address before signing in.' });
  }

  const token = readCookie(req, cookieName);
  if (token) await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [hashToken(token)]);
  const session = await createSession(pool, user.id, req.body.remember === true);
  setSessionCookie(res, session);
  return res.json({ user: safeUser(user) });
}));

app.post('/api/auth/logout', requireSameOrigin, asyncRoute(async (req, res) => {
  const token = readCookie(req, cookieName);
  if (pool && token) {
    await ensureSchema();
    await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [hashToken(token)]);
  }
  res.clearCookie(cookieName, cookieOptions());
  res.status(204).end();
}));

app.post('/api/auth/email-verification/request', requireSameOrigin, emailVerificationRequestLimiter, asyncRoute(async (req, res) => {
  await ensureSchema();
  const email = normalizeEmail(req.body?.email);
  if (!validEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });

  const result = await pool.query(
    `SELECT id, full_name, email FROM users
     WHERE email = $1 AND role = ANY($2) AND status = ANY($3)`,
    [email, RESETTABLE_ROLES, ['active', 'pending']],
  );
  const user = result.rows[0];
  if (user) {
    const verificationResult = await pool.query(
      'SELECT email_verified_at FROM users WHERE id = $1',
      [user.id],
    );
    if (!verificationResult.rows[0]?.email_verified_at) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const verification = await createEmailVerification(client, user.id);
        await client.query('COMMIT');
        try {
          await sendResendEmail({
            to: user.email,
            ...verificationEmail({
              name: user.full_name,
              verificationUrl: `${appPublicUrl(req)}/#verify-email=${verification.token}`,
            }),
          });
        } catch (emailError) {
          console.error('Verification email resend could not be sent.', {
            code: emailError.code ?? 'EMAIL_DELIVERY_FAILED',
          });
        }
      } catch (databaseError) {
        await client.query('ROLLBACK');
        throw databaseError;
      } finally {
        client.release();
      }
    }
  }
  return res.status(202).json({ requested: true });
}));

app.post('/api/auth/email-verification/confirm', requireSameOrigin, passwordResetConfirmLimiter, asyncRoute(async (req, res) => {
  await ensureSchema();
  const token = req.body?.token;
  if (!isWellFormedResetToken(token)) {
    return res.status(400).json({ error: 'This verification link is invalid or has expired.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const consumed = await client.query(
      `UPDATE email_verification_tokens t
       SET used_at = now()
       FROM users u
       WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > now()
         AND u.id = t.user_id
         AND u.status = ANY($2)
       RETURNING t.user_id, u.role`,
      [hashToken(token), ['active', 'pending']],
    );
    if (!consumed.rowCount) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This verification link is invalid or has expired.' });
    }
    const userId = consumed.rows[0].user_id;
    await client.query(
      'UPDATE users SET email_verified_at = now() WHERE id = $1',
      [userId],
    );
    await client.query(
      'UPDATE email_verification_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
      [userId],
    );
    await client.query('COMMIT');
    return res.json({ verified: true, role: consumed.rows[0].role });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/auth/password-reset', requireSameOrigin, passwordResetRequestLimiter, asyncRoute(async (req, res) => {
  await ensureSchema();
  const email = normalizeEmail(req.body?.email);
  if (!validEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });

  const result = await pool.query(
    `SELECT id, full_name, email FROM users
     WHERE email = $1 AND role = ANY($2) AND status = 'active'`,
    [email, RESETTABLE_ROLES],
  );
  const user = result.rows[0];
  if (user) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
        [user.id],
      );
      const reset = createResetToken();
      await client.query(
        'INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
        [hashToken(reset.token), user.id, reset.expiresAt],
      );
      await client.query('COMMIT');
      try {
        await sendResendEmail({
          to: user.email,
          ...passwordResetEmail({
            name: user.full_name,
            resetUrl: `${appPublicUrl(req)}/#reset-password=${reset.token}`,
          }),
        });
      } catch (emailError) {
        console.error('Password reset email could not be sent.', {
          code: emailError.code ?? 'EMAIL_DELIVERY_FAILED',
        });
      }
    } catch (databaseError) {
      await client.query('ROLLBACK');
      throw databaseError;
    } finally {
      client.release();
    }
  }
  return res.status(202).json({ requested: true });
}));

app.post('/api/auth/password-reset/confirm', requireSameOrigin, passwordResetConfirmLimiter, asyncRoute(async (req, res) => {
  await ensureSchema();
  const { token, password } = req.body ?? {};
  const invalidLink = 'This reset link is invalid or has expired. Request a new password reset email.';
  if (!isWellFormedResetToken(token)) return res.status(400).json({ error: invalidLink });
  const problem = passwordProblem(password);
  if (problem) return res.status(400).json({ error: problem });

  const passwordHash = await hashPassword(password);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Consuming the token is the atomic step: only one request can win, and it must still be
    // unused, unexpired, and belong to an active owner or doctor.
    const consumed = await client.query(
      `UPDATE password_reset_tokens t
       SET used_at = now()
       FROM users u
       WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > now()
         AND u.id = t.user_id AND u.status = 'active' AND u.role = ANY($2)
       RETURNING t.user_id, u.role`,
      [hashToken(token), RESETTABLE_ROLES],
    );
    if (!consumed.rowCount) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: invalidLink });
    }
    const { user_id: userId, role } = consumed.rows[0];
    await client.query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, userId]);
    await client.query('DELETE FROM auth_sessions WHERE user_id = $1', [userId]);
    await client.query(
      'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
      [userId],
    );
    await client.query('COMMIT');
    return res.json({ role });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/owner/doctors', requireOwner, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT d.id, d.full_name, d.specialization,
            json_agg(json_build_object(
              'weekday', w.weekday,
              'isAvailable', COALESCE(a.is_available, w.weekday BETWEEN 1 AND 6),
              'startsAt', COALESCE(to_char(a.starts_at, 'HH24:MI'), '08:00'),
              'endsAt', COALESCE(to_char(a.ends_at, 'HH24:MI'), '18:00')
            ) ORDER BY w.weekday) AS availability
     FROM users d
     CROSS JOIN generate_series(0, 6) AS w(weekday)
     LEFT JOIN doctor_availability a ON a.doctor_id = d.id AND a.weekday = w.weekday
     WHERE d.role = 'doctor' AND d.status = 'active'
     GROUP BY d.id
     ORDER BY d.full_name ASC`,
  );
  res.json({
    doctors: result.rows.map((row) => ({
      id: row.id,
      fullName: row.full_name,
      specialization: row.specialization,
      availability: row.availability,
    })),
  });
}));

app.get('/api/owner/services', requireOwner, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT service_id AS "serviceId", is_enabled AS "isEnabled", updated_at AS "updatedAt"
     FROM clinic_services`,
  );
  res.json({ services: result.rows });
}));

app.get('/api/owner/appointments/availability', requireOwner, asyncRoute(async (req, res) => {
  const { date, serviceId } = req.query;
  const preferredDoctorId = req.query.doctorId || null;
  const service = appointmentServices.get(serviceId);
  if (!validDateOnly(date)) return res.status(400).json({ error: 'Choose a valid appointment date.' });
  if (!service) return res.status(400).json({ error: 'Choose a valid clinic service.' });
  if (preferredDoctorId !== null && (typeof preferredDoctorId !== 'string' || !/^[0-9a-f-]{36}$/i.test(preferredDoctorId))) {
    return res.status(400).json({ error: 'Choose a valid veterinarian or any available veterinarian.' });
  }
  const serviceSetting = await pool.query(
    'SELECT is_enabled FROM clinic_services WHERE service_id = $1',
    [serviceId],
  );
  if (!serviceSetting.rows[0]?.is_enabled) {
    return res.status(400).json({ error: 'This clinic service is currently unavailable for booking.' });
  }

  const dayStart = new Date(`${date}T00:00:00+08:00`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const weekdayName = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Manila',
    weekday: 'short',
  }).format(dayStart);
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayName);
  const doctorsResult = await pool.query(
    `SELECT u.id, COALESCE(a.weekday, $1)::smallint AS weekday,
            COALESCE(a.is_available, $1 BETWEEN 1 AND 6) AS is_available,
            COALESCE(a.starts_at, '08:00'::time) AS starts_at,
            COALESCE(a.ends_at, '18:00'::time) AS ends_at
     FROM users u
     LEFT JOIN doctor_availability a ON a.doctor_id = u.id AND a.weekday = $1
     WHERE u.role = 'doctor' AND u.status = 'active'
       AND ($2::text IS NULL OR u.id = $2)
     ORDER BY u.full_name, u.id`,
    [weekday, preferredDoctorId],
  );
  if (doctorsResult.rows.length === 0) return res.json({ times: [] });

  const doctorIds = doctorsResult.rows.map((doctor) => doctor.id);
  const appointmentsResult = await pool.query(
    `SELECT doctor_id, scheduled_at, duration_minutes
     FROM appointments
     WHERE doctor_id = ANY($1::text[])
       AND status IN ('pending', 'confirmed')
       AND scheduled_at < $3::timestamptz
       AND scheduled_at + (duration_minutes * interval '1 minute') > $2::timestamptz`,
    [doctorIds, dayStart, dayEnd],
  );

  res.json({
    times: availableAppointmentTimes(
      date,
      service.durationMinutes,
      doctorsResult.rows,
      appointmentsResult.rows,
      preferredDoctorId,
    ),
  });
}));

app.get('/api/owner/profile', requireOwner, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, full_name AS "fullName", email, phone, province, city, barangay
     FROM users WHERE id = $1 AND role = 'owner'`,
    [req.user.id],
  );
  res.json({ profile: result.rows[0] ?? null });
}));

app.patch('/api/owner/profile', requireSameOrigin, requireOwner, asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
  const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
  const province = typeof body.province === 'string' ? body.province.trim() : '';
  const city = typeof body.city === 'string' ? body.city.trim() : '';
  const barangay = typeof body.barangay === 'string' ? body.barangay.trim() : '';
  if (!validText(fullName, 120) || phone.length > 32 || province.length > 120 || city.length > 120 || barangay.length > 120) {
    return res.status(400).json({ error: 'Enter a name and valid contact or address details.' });
  }
  const result = await pool.query(
    `UPDATE users
     SET full_name = $2, phone = $3, province = $4, city = $5, barangay = $6, updated_by = $7
     WHERE id = $1 AND role = 'owner'
     RETURNING id, full_name AS "fullName", email, phone, province, city, barangay`,
    [req.user.id, fullName, phone, province || null, city || null, barangay || null, req.user.id],
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Your owner profile could not be found.' });
  return res.json({ profile: result.rows[0] });
}));

app.get('/api/owner/pets', requireOwner, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, name, species, breed, date_of_birth, created_at
     FROM pets
     WHERE owner_id = $1
     ORDER BY created_at ASC`,
    [req.user.id],
  );
  res.json({
    pets: result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      species: row.species,
      breed: row.breed,
      dateOfBirth: row.date_of_birth,
      createdAt: row.created_at,
    })),
  });
}));

app.patch('/api/owner/pets/:id', requireSameOrigin, requireOwner, asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const species = body.species;
  const breed = typeof body.breed === 'string' ? body.breed.trim() : '';
  const dateOfBirth = body.dateOfBirth === '' ? null : body.dateOfBirth ?? null;
  if (!validText(name, 80)) return res.status(400).json({ error: 'Enter a pet name (up to 80 characters).' });
  if (!['Dog', 'Cat', 'Bird', 'Rabbit', 'Other'].includes(species)) {
    return res.status(400).json({ error: 'Choose a valid pet species.' });
  }
  if (typeof body.breed !== 'string' || breed.length > 80) {
    return res.status(400).json({ error: 'Breed must be 80 characters or fewer.' });
  }
  if (dateOfBirth !== null && (!validDateOnly(dateOfBirth) || dateOfBirth > manilaToday())) {
    return res.status(400).json({ error: 'Enter a valid date of birth that is not in the future.' });
  }
  const result = await pool.query(
    `UPDATE pets
     SET name = $3, species = $4, breed = $5, date_of_birth = $6
     WHERE id = $1 AND owner_id = $2
     RETURNING id, name, species, breed, date_of_birth, created_at`,
    [req.params.id, req.user.id, name, species, breed, dateOfBirth],
  );
  if (!result.rowCount) return res.status(404).json({ error: 'That pet profile could not be found.' });
  const row = result.rows[0];
  return res.json({
    pet: {
      id: row.id,
      name: row.name,
      species: row.species,
      breed: row.breed,
      dateOfBirth: row.date_of_birth,
      createdAt: row.created_at,
    },
  });
}));

app.get('/api/owner/medical-records', requireOwner, asyncRoute(async (req, res) => {
  const [records, labResults] = await Promise.all([
    pool.query(
      `SELECT r.id, r.pet_id AS "petId", r.appointment_id AS "appointmentId",
              r.record_type AS "recordType", r.summary, r.diagnosis, r.treatment,
              r.follow_up_at AS "followUpAt",
              r.follow_up_type AS "followUpType",
              r.follow_up_medicine_name AS "followUpMedicineName",
              r.follow_up_medicine_dose AS "followUpMedicineDose",
              r.follow_up_medicine_instructions AS "followUpMedicineInstructions",
              a.scheduled_at AS "followUpAppointmentAt",
              a.status AS "followUpAppointmentStatus",
              r.follow_up_completed_at AS "followUpCompletedAt", r.created_at AS "createdAt",
              p.name AS "petName", p.species, d.full_name AS "doctorName"
       FROM clinical_records r
       JOIN pets p ON p.id = r.pet_id
       JOIN users d ON d.id = r.doctor_id
       LEFT JOIN appointments a ON a.id = r.appointment_id
       WHERE p.owner_id = $1
       ORDER BY r.created_at DESC
       LIMIT 300`,
      [req.user.id],
    ),
    pool.query(
      `SELECT l.id, l.pet_id AS "petId", l.appointment_id AS "appointmentId",
              l.test_name AS "testName", l.status, l.result_text AS "resultText",
              l.reason, l.expected_at AS "expectedAt",
              l.requested_at AS "requestedAt", l.reviewed_at AS "reviewedAt",
              p.name AS "petName", p.species, d.full_name AS "doctorName"
       FROM lab_results l
       JOIN pets p ON p.id = l.pet_id
       JOIN users d ON d.id = l.doctor_id
       WHERE p.owner_id = $1
       ORDER BY l.requested_at DESC
       LIMIT 300`,
      [req.user.id],
    ),
  ]);
  res.json({ records: records.rows, labResults: labResults.rows });
}));

app.get('/api/owner/notifications/unread-count', requireOwner, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT count(*)::integer AS count
     FROM activity_events
     WHERE recipient_owner_id = $1 AND owner_read_at IS NULL`,
    [req.user.id],
  );
  return res.json({ unreadCount: result.rows[0].count });
}));

app.get('/api/owner/notifications', requireOwner, asyncRoute(async (req, res) => {
  const [events, unread] = await Promise.all([
    pool.query(
      `SELECT id, actor_name, actor_role, event_type, title, detail,
              entity_type, entity_id, created_at, owner_read_at AS read_at
       FROM activity_events
       WHERE recipient_owner_id = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [req.user.id],
    ),
    pool.query(
      `SELECT count(*)::integer AS count
       FROM activity_events
       WHERE recipient_owner_id = $1 AND owner_read_at IS NULL`,
      [req.user.id],
    ),
  ]);
  return res.json({
    notifications: events.rows.map(activityEventDto),
    unreadCount: unread.rows[0].count,
  });
}));

app.post('/api/owner/notifications/read', requireSameOrigin, requireOwner, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `UPDATE activity_events
     SET owner_read_at = now()
     WHERE recipient_owner_id = $1 AND owner_read_at IS NULL`,
    [req.user.id],
  );
  return res.json({ markedRead: result.rowCount });
}));

app.post('/api/owner/notifications/:id/read', requireSameOrigin, requireOwner, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `UPDATE activity_events
     SET owner_read_at = now()
     WHERE id = $1 AND recipient_owner_id = $2 AND owner_read_at IS NULL
     RETURNING id`,
    [req.params.id, req.user.id],
  );
  if (!result.rowCount) return res.status(404).json({ error: 'That unread notification was not found.' });
  return res.json({ markedRead: true });
}));

app.post('/api/owner/pets', requireSameOrigin, requireOwner, asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const species = body.species;
  const breed = typeof body.breed === 'string' ? body.breed.trim() : '';
  const dateOfBirth = body.dateOfBirth === '' ? null : body.dateOfBirth ?? null;
  if (!validText(name, 80)) return res.status(400).json({ error: 'Enter a pet name (up to 80 characters).' });
  if (!['Dog', 'Cat', 'Bird', 'Rabbit', 'Other'].includes(species)) {
    return res.status(400).json({ error: 'Choose a valid pet species.' });
  }
  if (typeof body.breed !== 'string' || body.breed.trim().length > 80) {
    return res.status(400).json({ error: 'Breed must be 80 characters or fewer.' });
  }
  if (
    dateOfBirth !== null
    && (
      typeof dateOfBirth !== 'string'
      || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)
      || !Number.isFinite(Date.parse(`${dateOfBirth}T00:00:00Z`))
      || new Date(`${dateOfBirth}T00:00:00Z`).toISOString().slice(0, 10) !== dateOfBirth
      || dateOfBirth > manilaToday()
    )
  ) {
    return res.status(400).json({ error: 'Enter a valid date of birth that is not in the future.' });
  }

  const result = await pool.query(
    `INSERT INTO pets (id, owner_id, name, species, breed, date_of_birth)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, name, species, breed, date_of_birth, created_at`,
    [randomUUID(), req.user.id, name, species, breed, dateOfBirth],
  );
  const row = result.rows[0];
  return res.status(201).json({
    pet: {
      id: row.id,
      name: row.name,
      species: row.species,
      breed: row.breed,
      dateOfBirth: row.date_of_birth,
      createdAt: row.created_at,
    },
  });
}));

app.get('/api/owner/appointments', requireOwner, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT a.id, a.pet_id, a.pet_name, p.species AS pet_species, p.breed AS pet_breed,
            a.service_id, a.doctor_id, a.scheduled_at, a.notes, a.status, a.request_source, a.created_at,
            d.full_name AS doctor_name,
            change_request.id AS change_request_id,
            change_request.request_type AS change_request_type,
            change_request.requested_scheduled_at AS change_request_scheduled_at,
            change_request.reason AS change_request_reason,
            change_request.created_at AS change_request_created_at
     FROM appointments a
     LEFT JOIN pets p ON p.id = a.pet_id
     LEFT JOIN users d ON d.id = a.doctor_id
     LEFT JOIN LATERAL (
       SELECT id, request_type, requested_scheduled_at, reason, created_at
       FROM appointment_change_requests
       WHERE appointment_id = a.id AND status = 'pending'
       ORDER BY created_at DESC
       LIMIT 1
     ) change_request ON true
     WHERE a.owner_id = $1
     ORDER BY a.scheduled_at DESC
     LIMIT 100`,
    [req.user.id],
  );
  res.json({ appointments: result.rows.map(appointmentDto) });
}));

app.post('/api/owner/appointments', requireSameOrigin, requireOwner, appointmentLimiter, asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const petId = body.petId;
  const serviceId = body.serviceId;
  const service = appointmentServices.get(serviceId);
  const doctorId = body.doctorId === '' ? null : body.doctorId ?? null;
  const notes = body.notes === undefined ? '' : body.notes;

  if (typeof petId !== 'string' || !/^[0-9a-f-]{36}$/i.test(petId)) {
    return res.status(400).json({ error: 'Choose one of your saved pet profiles.' });
  }
  if (!service) return res.status(400).json({ error: 'Choose a valid clinic service.' });
  const serviceAvailability = await pool.query(
    'SELECT is_enabled FROM clinic_services WHERE service_id = $1',
    [serviceId],
  );
  if (!serviceAvailability.rows[0]?.is_enabled) {
    return res.status(400).json({ error: 'This clinic service is currently unavailable for booking.' });
  }
  if (doctorId !== null && (typeof doctorId !== 'string' || !/^[0-9a-f-]{36}$/i.test(doctorId))) {
    return res.status(400).json({ error: 'Choose a valid veterinarian or select any available veterinarian.' });
  }
  if (!isValidAppointmentTime(body.scheduledAt, service.durationMinutes)) {
    return res.status(400).json({ error: 'Choose a future half-hour time within the next 90 days.' });
  }
  if (typeof notes !== 'string' || notes.trim().length > 500) {
    return res.status(400).json({ error: 'Visit notes must be 500 characters or fewer.' });
  }

  const petResult = await pool.query(
    'SELECT id, name FROM pets WHERE id = $1 AND owner_id = $2',
    [petId, req.user.id],
  );
  if (!petResult.rowCount) return res.status(404).json({ error: 'That pet profile could not be found in your account.' });

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const assignedDoctorId = await findBookableDoctor(
      client,
      body.scheduledAt,
      service.durationMinutes,
      doctorId,
    );
    if (!assignedDoctorId) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(409).json({
        error: doctorId
          ? 'That veterinarian is unavailable or already has an overlapping appointment at the selected time.'
          : 'No veterinarian is free at the selected time. Choose another time or veterinarian.',
      });
    }

    const appointmentId = randomUUID();
    await client.query(
      `INSERT INTO appointments (
         id, owner_id, pet_id, pet_name, service_id, doctor_id, scheduled_at,
         duration_minutes, notes, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending')`,
      [
        appointmentId, req.user.id, petId, petResult.rows[0].name, serviceId, assignedDoctorId,
        body.scheduledAt, service.durationMinutes, notes.trim(),
      ],
    );
    const result = await client.query(
      `SELECT a.id, a.pet_id, a.pet_name, p.species AS pet_species, p.breed AS pet_breed,
              a.service_id, a.doctor_id, d.full_name AS doctor_name, a.scheduled_at,
              a.request_source,
              a.notes, a.status, a.created_at
       FROM appointments a
       LEFT JOIN pets p ON p.id = a.pet_id
       LEFT JOIN users d ON d.id = a.doctor_id
       WHERE a.id = $1`,
      [appointmentId],
    );
    if (!result.rows[0]) throw new Error('The saved appointment could not be loaded.');

    await client.query('COMMIT');
    transactionOpen = false;
    return res.status(201).json({ appointment: appointmentDto(result.rows[0]) });
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Appointment booking rollback failed.', {
          code: rollbackError.code ?? 'ROLLBACK_FAILED',
        });
      }
    }
    if (error.code === '23505') {
      return res.status(409).json({ error: 'That time was just booked. Refresh the schedule and choose another slot.' });
    }
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/owner/appointments/:id/change-requests', requireSameOrigin, requireOwner, appointmentLimiter, asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const requestType = body.type;
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!['reschedule', 'cancel'].includes(requestType)) {
    return res.status(400).json({ error: 'Choose a reschedule or cancellation request.' });
  }
  if (typeof body.reason !== 'undefined' && typeof body.reason !== 'string') {
    return res.status(400).json({ error: 'The request note must be text.' });
  }
  if (reason.length > 500) {
    return res.status(400).json({ error: 'The request note must be 500 characters or fewer.' });
  }

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const appointmentResult = await client.query(
      `SELECT id, pet_name, service_id, doctor_id, scheduled_at,
              duration_minutes, status
       FROM appointments
       WHERE id = $1 AND owner_id = $2
       FOR UPDATE`,
      [req.params.id, req.user.id],
    );
    const appointment = appointmentResult.rows[0];
    if (!appointment) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(404).json({ error: 'That appointment could not be found in your account.' });
    }
    if (!canRequestAppointmentChange(appointment.status, appointment.scheduled_at)) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(409).json({ error: 'Only future confirmed appointments can be changed.' });
    }

    let requestedScheduledAt = null;
    if (requestType === 'reschedule') {
      if (!appointment.doctor_id) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(409).json({ error: 'This appointment does not have an assigned veterinarian to reschedule with.' });
      }
      if (!isValidAppointmentTime(body.scheduledAt, appointment.duration_minutes)) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(400).json({ error: 'Choose a future half-hour time within the next 90 days.' });
      }
      if (new Date(body.scheduledAt).getTime() === new Date(appointment.scheduled_at).getTime()) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(400).json({ error: 'Choose a different appointment time.' });
      }
      const serviceResult = await client.query(
        'SELECT is_enabled FROM clinic_services WHERE service_id = $1',
        [appointment.service_id],
      );
      if (!serviceResult.rows[0]?.is_enabled) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(409).json({ error: 'This clinic service is currently unavailable for rescheduling.' });
      }
      const availableDoctorId = await findBookableDoctor(
        client,
        body.scheduledAt,
        appointment.duration_minutes,
        appointment.doctor_id,
      );
      if (availableDoctorId !== appointment.doctor_id) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(409).json({ error: 'That veterinarian has no open time at the requested slot. Choose another available time.' });
      }
      requestedScheduledAt = body.scheduledAt;
    }

    const pendingResult = await client.query(
      `SELECT id FROM appointment_change_requests
       WHERE appointment_id = $1 AND status = 'pending'`,
      [appointment.id],
    );
    if (pendingResult.rowCount) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(409).json({ error: 'A change request for this appointment is already awaiting clinic review.' });
    }

    const requestId = randomUUID();
    const savedRequest = await client.query(
      `INSERT INTO appointment_change_requests (
         id, appointment_id, request_type, requested_scheduled_at, reason
       ) VALUES ($1, $2, $3, $4, $5)
       RETURNING created_at`,
      [requestId, appointment.id, requestType, requestedScheduledAt, reason],
    );
    const requestedTime = requestedScheduledAt
      ? new Date(requestedScheduledAt).toLocaleString('en-PH', {
        timeZone: 'Asia/Manila',
        dateStyle: 'medium',
        timeStyle: 'short',
      })
      : null;
    await insertAppointmentChangeActivity(client, {
      actorId: req.user.id,
      appointmentId: appointment.id,
      eventType: requestType === 'cancel' ? 'appointment_cancellation_requested' : 'appointment_reschedule_requested',
      title: requestType === 'cancel' ? 'Appointment cancellation requested' : 'Appointment reschedule requested',
      detail: `${appointment.pet_name} · ${appointment.service_id}${requestedTime ? ` · Requested ${requestedTime}` : ''}`,
    });

    await client.query('COMMIT');
    transactionOpen = false;
    return res.status(201).json({
      request: {
        id: requestId,
        type: requestType,
        status: 'pending',
        requestedScheduledAt,
        reason,
        createdAt: savedRequest.rows[0].created_at,
      },
    });
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Appointment change request rollback failed.', {
          code: rollbackError.code ?? 'ROLLBACK_FAILED',
        });
      }
    }
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A change request for this appointment is already awaiting clinic review.' });
    }
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/owner/appointments/:id/cancel', requireSameOrigin, requireOwner, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `UPDATE appointments
     SET status = 'cancelled', updated_by = $3, updated_at = now()
     WHERE id = $1 AND owner_id = $2 AND status = 'pending'
     RETURNING id`,
    [req.params.id, req.user.id, req.user.id],
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Only your pending appointment requests can be cancelled.' });
  return res.json({ cancelled: true });
}));

app.post('/api/owner/appointments/:id/decision', requireSameOrigin, requireOwner, asyncRoute(async (req, res) => {
  const decision = req.body?.decision;
  if (!['confirm', 'decline'].includes(decision)) {
    return res.status(400).json({ error: 'Choose confirm or decline for this revisit request.' });
  }
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const appointmentResult = await client.query(
      `SELECT id, doctor_id, scheduled_at, duration_minutes
       FROM appointments
       WHERE id = $1 AND owner_id = $2 AND status = 'pending'
         AND request_source = 'doctor_follow_up'
       FOR UPDATE`,
      [req.params.id, req.user.id],
    );
    const appointment = appointmentResult.rows[0];
    if (!appointment) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(404).json({ error: 'That pending revisit request was not found.' });
    }

    if (decision === 'confirm') {
      if (!appointment.doctor_id || !await doctorIsAvailable(
        appointment.doctor_id,
        appointment.scheduled_at,
        appointment.duration_minutes,
      )) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(409).json({ error: 'The veterinarian is no longer available at that time. Contact the clinic to choose another visit time.' });
      }
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1)::bigint)',
        [appointment.doctor_id],
      );
      const conflict = await client.query(
        `SELECT id FROM appointments
         WHERE doctor_id = $1 AND status IN ('pending', 'confirmed') AND id <> $2
           AND scheduled_at < $3::timestamptz + ($4::integer * interval '1 minute')
           AND scheduled_at + (duration_minutes * interval '1 minute') > $3::timestamptz
         LIMIT 1`,
        [appointment.doctor_id, appointment.id, appointment.scheduled_at, appointment.duration_minutes],
      );
      if (conflict.rowCount) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(409).json({ error: 'That visit time is no longer available. Contact the clinic to choose another time.' });
      }
    }

    const status = decision === 'confirm' ? 'confirmed' : 'declined';
    await client.query(
      'UPDATE appointments SET status = $2, updated_by = $3, updated_at = now() WHERE id = $1',
      [appointment.id, status, req.user.id],
    );
    await client.query('COMMIT');
    transactionOpen = false;
    return res.json({ appointment: { id: appointment.id, status } });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/owner/conversations', requireOwner, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id, c.pet_id AS "petId", c.doctor_id AS "doctorId",
            p.name AS "petName", d.full_name AS "doctorName",
            c.updated_at AS "updatedAt",
            latest.body AS "latestMessage", latest.created_at AS "latestMessageAt",
            COALESCE(unread.count, 0)::integer AS "unreadCount"
     FROM doctor_conversations c
     JOIN pets p ON p.id = c.pet_id
     JOIN users d ON d.id = c.doctor_id
     LEFT JOIN LATERAL (
       SELECT body, created_at FROM doctor_messages
       WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1
     ) latest ON true
     LEFT JOIN LATERAL (
       SELECT count(*) AS count FROM doctor_messages
       WHERE conversation_id = c.id AND sender_id <> $1 AND read_at IS NULL
     ) unread ON true
     WHERE c.owner_id = $1
     ORDER BY COALESCE(latest.created_at, c.updated_at) DESC
     LIMIT 200`,
    [req.user.id],
  );
  res.json({ conversations: result.rows });
}));

app.post('/api/owner/conversations', requireSameOrigin, requireOwner, asyncRoute(async (req, res) => {
  const { petId, doctorId, body } = req.body ?? {};
  if (
    typeof petId !== 'string' || !/^[0-9a-f-]{36}$/i.test(petId)
    || typeof doctorId !== 'string' || !/^[0-9a-f-]{36}$/i.test(doctorId)
    || !validText(body, 2000)
  ) {
    return res.status(400).json({ error: 'Choose your pet and a veterinarian, then enter a message.' });
  }
  const petResult = await pool.query(
    'SELECT id FROM pets WHERE id = $1 AND owner_id = $2',
    [petId, req.user.id],
  );
  if (!petResult.rowCount) return res.status(404).json({ error: 'That pet profile could not be found in your account.' });
  const doctorResult = await pool.query(
    "SELECT id FROM users WHERE id = $1 AND role = 'doctor' AND status = 'active'",
    [doctorId],
  );
  if (!doctorResult.rowCount) return res.status(404).json({ error: 'That veterinarian is not available.' });

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const conversation = await client.query(
      `INSERT INTO doctor_conversations (id, owner_id, doctor_id, pet_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (owner_id, doctor_id, pet_id)
       DO UPDATE SET updated_at = now()
       RETURNING id`,
      [randomUUID(), req.user.id, doctorId, petId],
    );
    const message = await client.query(
      `INSERT INTO doctor_messages (id, conversation_id, sender_id, body)
       VALUES ($1, $2, $3, $4)
       RETURNING id, sender_id AS "senderId", body, created_at AS "createdAt", read_at AS "readAt"`,
      [randomUUID(), conversation.rows[0].id, req.user.id, body.trim()],
    );
    await client.query('COMMIT');
    transactionOpen = false;
    return res.status(201).json({ conversationId: conversation.rows[0].id, message: message.rows[0] });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/owner/conversations/:id/messages', requireOwner, asyncRoute(async (req, res) => {
  const conversation = await pool.query(
    'SELECT id FROM doctor_conversations WHERE id = $1 AND owner_id = $2',
    [req.params.id, req.user.id],
  );
  if (!conversation.rowCount) return res.status(404).json({ error: 'That conversation was not found.' });
  await pool.query(
    `UPDATE doctor_messages SET read_at = now()
     WHERE conversation_id = $1 AND sender_id <> $2 AND read_at IS NULL`,
    [req.params.id, req.user.id],
  );
  const result = await pool.query(
    `SELECT id, sender_id AS "senderId", body, created_at AS "createdAt", read_at AS "readAt"
     FROM doctor_messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
    [req.params.id],
  );
  res.json({ messages: result.rows });
}));

app.post('/api/owner/conversations/:id/messages', requireSameOrigin, requireOwner, asyncRoute(async (req, res) => {
  const body = req.body?.body;
  if (!validText(body, 2000)) return res.status(400).json({ error: 'Enter a message up to 2,000 characters.' });
  const client = await pool.connect();
  try {
    const conversation = await client.query(
      'SELECT id FROM doctor_conversations WHERE id = $1 AND owner_id = $2',
      [req.params.id, req.user.id],
    );
    if (!conversation.rowCount) return res.status(404).json({ error: 'That conversation was not found.' });
    const result = await client.query(
      `INSERT INTO doctor_messages (id, conversation_id, sender_id, body)
       VALUES ($1, $2, $3, $4)
       RETURNING id, sender_id AS "senderId", body, created_at AS "createdAt", read_at AS "readAt"`,
      [randomUUID(), req.params.id, req.user.id, body.trim()],
    );
    await client.query('UPDATE doctor_conversations SET updated_at = now() WHERE id = $1', [req.params.id]);
    return res.status(201).json({ message: result.rows[0] });
  } finally {
    client.release();
  }
}));

app.get('/api/owner/orders', requireOwner, asyncRoute(async (req, res) => {
  await processExpiredPendingOrders();
  const result = await pool.query(
    `SELECT o.id, o.status, o.payment_method AS "paymentMethod",
            o.fulfillment_method AS "fulfillmentMethod",
            o.delivery_address AS "deliveryAddress", o.contact_phone AS "contactPhone",
            o.total_amount AS "totalAmount", o.created_at AS "createdAt",
            COALESCE(json_agg(json_build_object(
              'productId', i.product_id, 'productName', i.product_name,
              'quantity', i.quantity, 'unitPrice', i.unit_price
            ) ORDER BY i.product_name) FILTER (WHERE i.id IS NOT NULL), '[]'::json) AS items
     FROM orders o
     LEFT JOIN order_items i ON i.order_id = o.id
     WHERE o.owner_id = $1
     GROUP BY o.id
     ORDER BY o.created_at DESC
     LIMIT 100`,
    [req.user.id],
  );
  res.json({ orders: result.rows });
}));

app.get('/api/owner/inventory', requireOwner, asyncRoute(async (_req, res) => {
  await processExpiredPendingOrders();
  const result = await pool.query(
    'SELECT product_id AS "productId", quantity, updated_at AS "updatedAt" FROM inventory_stock ORDER BY product_id',
  );
  res.json({ inventory: result.rows });
}));

app.post('/api/owner/orders', requireSameOrigin, requireOwner, appointmentLimiter, asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const items = body.items;
  const fulfillmentMethod = body.fulfillmentMethod;
  const deliveryAddress = typeof body.deliveryAddress === 'string' ? body.deliveryAddress.trim() : '';
  const contactPhone = typeof body.contactPhone === 'string' ? body.contactPhone.trim() : '';
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    return res.status(400).json({ error: 'Add between 1 and 50 products to your order.' });
  }
  if (!['clinic_pickup', 'delivery'].includes(fulfillmentMethod)) {
    return res.status(400).json({ error: 'Choose clinic pickup or delivery.' });
  }
  if (fulfillmentMethod === 'delivery' && !validText(deliveryAddress, 500)) {
    return res.status(400).json({ error: 'Enter a delivery address up to 500 characters.' });
  }
  if (!validText(contactPhone, 32)) return res.status(400).json({ error: 'Enter a contact phone number.' });

  const orderItems = new Map();
  for (const item of items) {
    if (
      typeof item?.productId !== 'string'
      || !Number.isInteger(item.sizeIndex)
      || !Number.isInteger(item.quantity)
      || item.quantity < 1
      || item.quantity > 20
    ) {
      return res.status(400).json({ error: 'One or more order items are invalid.' });
    }
    const product = productCatalog.get(item.productId);
    const size = product?.sizes[item.sizeIndex];
    if (!product || !size) return res.status(400).json({ error: 'One or more products are no longer available.' });
    const key = `${item.productId}:${item.sizeIndex}`;
    const existing = orderItems.get(key);
    const quantity = (existing?.quantity ?? 0) + item.quantity;
    if (quantity > 20) return res.status(400).json({ error: 'A product cannot exceed 20 units per order.' });
    orderItems.set(key, {
      productId: item.productId,
      productName: `${product.name}${size.label === 'Standard' ? '' : ` · ${size.label}`}`,
      quantity,
      unitPrice: size.price,
    });
  }
  const lines = [...orderItems.values()];
  const total = lines.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  if (total <= 0 || total > 10000000) return res.status(400).json({ error: 'The order total is outside the allowed range.' });

  await processExpiredPendingOrders();
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const inventoryResult = await client.query(
      `SELECT product_id, quantity
       FROM inventory_stock
       WHERE product_id = ANY($1::text[])
       ORDER BY product_id
       FOR UPDATE`,
      [[...new Set(lines.map((item) => item.productId))]],
    );
    const shortages = getInventoryShortages(lines, inventoryResult.rows);
    if (shortages.length > 0) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      const details = shortages.map(({ productId, available, requested }) => {
        const productName = productCatalog.get(productId)?.name ?? productId;
        return `${productName}: ${available} available, ${requested} requested`;
      });
      return res.status(409).json({
        error: `Stock changed before checkout. ${details.join('; ')}. Update your cart and try again.`,
      });
    }

    const orderId = randomUUID();
    const paymentMethod = fulfillmentMethod === 'delivery' ? 'cash_on_delivery' : 'pay_at_clinic';
    await client.query(
      `INSERT INTO orders (
         id, owner_id, status, payment_method, fulfillment_method,
         delivery_address, contact_phone, total_amount, stock_reserved, updated_by
       ) VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, true, $2)`,
      [
        orderId, req.user.id, paymentMethod, fulfillmentMethod,
        fulfillmentMethod === 'delivery' ? deliveryAddress : '', contactPhone, total,
      ],
    );
    for (const item of lines) {
      await client.query(
        `INSERT INTO order_items (id, order_id, product_id, product_name, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), orderId, item.productId, item.productName, item.quantity, item.unitPrice],
      );
    }
    const requestedByProduct = new Map();
    for (const item of lines) {
      requestedByProduct.set(item.productId, (requestedByProduct.get(item.productId) ?? 0) + item.quantity);
    }
    for (const [productId, quantity] of requestedByProduct) {
      await client.query(
        'UPDATE inventory_stock SET quantity = quantity - $2, updated_at = now() WHERE product_id = $1',
        [productId, quantity],
      );
    }
    await client.query('COMMIT');
    transactionOpen = false;
    refreshPendingOrderExpirySchedule();
    return res.status(201).json({ order: { id: orderId, status: 'pending', totalAmount: total } });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/staff/appointments', requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = req.user.role === 'doctor'
    ? await pool.query(
      `SELECT a.id, a.pet_name, a.service_id, a.doctor_id, a.scheduled_at, a.request_source,
              a.pet_id, p.species AS pet_species, p.breed AS pet_breed,
              a.notes, a.status, a.created_at, o.full_name AS owner_name,
              o.email AS owner_email, o.phone AS owner_phone, d.full_name AS doctor_name
       FROM appointments a
       JOIN users o ON o.id = a.owner_id
       LEFT JOIN pets p ON p.id = a.pet_id
       LEFT JOIN users d ON d.id = a.doctor_id
       WHERE a.status = 'pending' AND a.request_source = 'owner'
         AND (a.doctor_id = $1 OR a.doctor_id IS NULL)
       ORDER BY a.scheduled_at ASC
       LIMIT 100`,
      [req.user.id],
    )
    : await pool.query(
      `SELECT a.id, a.pet_name, a.service_id, a.doctor_id, a.scheduled_at, a.request_source,
              a.pet_id, p.species AS pet_species, p.breed AS pet_breed,
              a.notes, a.status, a.created_at, o.full_name AS owner_name,
              o.email AS owner_email, o.phone AS owner_phone, d.full_name AS doctor_name
       FROM appointments a
       JOIN users o ON o.id = a.owner_id
       LEFT JOIN pets p ON p.id = a.pet_id
       LEFT JOIN users d ON d.id = a.doctor_id
       WHERE a.status = 'pending' AND a.request_source = 'owner'
       ORDER BY a.scheduled_at ASC
       LIMIT 100`,
    );
  res.json({ appointments: result.rows.map(appointmentDto) });
}));

app.get('/api/staff/appointment-change-requests', requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT r.id, r.appointment_id, r.request_type, r.requested_scheduled_at,
            r.reason, r.created_at, a.pet_name, a.service_id, a.scheduled_at AS appointment_scheduled_at,
            a.status AS appointment_status, a.doctor_id, o.full_name AS owner_name, o.phone AS owner_phone,
            d.full_name AS doctor_name
     FROM appointment_change_requests r
     JOIN appointments a ON a.id = r.appointment_id
     JOIN users o ON o.id = a.owner_id
     LEFT JOIN users d ON d.id = a.doctor_id
     WHERE r.status = 'pending'
       AND ($1 = 'admin' OR a.doctor_id = $2)
     ORDER BY r.created_at ASC
     LIMIT 100`,
    [req.user.role, req.user.id],
  );
  res.json({
    requests: result.rows.map((row) => ({
      id: row.id,
      appointmentId: row.appointment_id,
      type: row.request_type,
      requestedScheduledAt: row.requested_scheduled_at,
      reason: row.reason,
      createdAt: row.created_at,
      appointmentScheduledAt: row.appointment_scheduled_at,
      appointmentStatus: row.appointment_status,
      petName: row.pet_name,
      serviceId: row.service_id,
      serviceName: appointmentServices.get(row.service_id)?.name ?? row.service_id,
      doctorId: row.doctor_id,
      doctorName: row.doctor_name,
      ownerName: row.owner_name,
      ownerPhone: row.owner_phone,
    })),
  });
}));

app.post('/api/staff/appointment-change-requests/:id/decision', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const decision = req.body?.decision;
  if (!['approve', 'decline'].includes(decision)) {
    return res.status(400).json({ error: 'Choose approve or decline for this appointment change request.' });
  }

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const requestResult = await client.query(
      `SELECT r.id, r.appointment_id, r.request_type, r.requested_scheduled_at,
              a.owner_id, a.pet_name, a.service_id, a.doctor_id, a.scheduled_at,
              a.duration_minutes, a.status AS appointment_status
       FROM appointment_change_requests r
       JOIN appointments a ON a.id = r.appointment_id
       WHERE r.id = $1 AND r.status = 'pending'
         AND ($2 = 'admin' OR a.doctor_id = $3)
       FOR UPDATE OF r, a`,
      [req.params.id, req.user.role, req.user.id],
    );
    const changeRequest = requestResult.rows[0];
    if (!changeRequest) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(404).json({ error: 'That pending appointment change request was not found or is assigned to another veterinarian.' });
    }
    if (decision === 'approve') {
      if (changeRequest.appointment_status !== 'confirmed') {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(409).json({ error: 'This appointment is no longer confirmed, so its change request cannot be approved.' });
      }
      if (!canRequestAppointmentChange(changeRequest.appointment_status, changeRequest.scheduled_at)) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(409).json({ error: 'This appointment has already started. Decline the stale change request instead.' });
      }

      if (changeRequest.request_type === 'cancel') {
        await client.query(
          `UPDATE appointments
           SET status = 'cancelled', updated_by = $2, updated_at = now()
           WHERE id = $1 AND status = 'confirmed'`,
          [changeRequest.appointment_id, req.user.id],
        );
      } else {
        const requestedTime = changeRequest.requested_scheduled_at;
        const requestedTimeIso = new Date(requestedTime).toISOString();
        if (
          !isValidAppointmentTime(requestedTimeIso, changeRequest.duration_minutes)
          || new Date(requestedTime).getTime() === new Date(changeRequest.scheduled_at).getTime()
        ) {
          await client.query('ROLLBACK');
          transactionOpen = false;
          return res.status(409).json({ error: 'The requested time is no longer valid. Decline this request and ask the owner to choose another slot.' });
        }
        const serviceAvailability = await client.query(
          'SELECT is_enabled FROM clinic_services WHERE service_id = $1',
          [changeRequest.service_id],
        );
        if (!serviceAvailability.rows[0]?.is_enabled) {
          await client.query('ROLLBACK');
          transactionOpen = false;
          return res.status(409).json({ error: 'This clinic service is no longer available for rescheduling.' });
        }
        const activeDoctor = await client.query(
          `SELECT id FROM users
           WHERE id = $1 AND role = 'doctor' AND status = 'active'`,
          [changeRequest.doctor_id],
        );
        if (!activeDoctor.rowCount) {
          await client.query('ROLLBACK');
          transactionOpen = false;
          return res.status(409).json({ error: 'The assigned veterinarian is no longer active. Decline this request and ask the owner to contact the clinic.' });
        }
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [changeRequest.doctor_id]);
        if (!await doctorIsAvailable(
          changeRequest.doctor_id,
          requestedTime,
          changeRequest.duration_minutes,
          client,
        )) {
          await client.query('ROLLBACK');
          transactionOpen = false;
          return res.status(409).json({ error: 'The veterinarian is no longer available at the requested time. Decline this request and ask the owner to choose another slot.' });
        }
        const conflict = await client.query(
          `SELECT id FROM appointments
           WHERE doctor_id = $1 AND status IN ('pending', 'confirmed') AND id <> $2
             AND scheduled_at < $3::timestamptz + ($4::integer * interval '1 minute')
             AND scheduled_at + (duration_minutes * interval '1 minute') > $3::timestamptz
           LIMIT 1`,
          [
            changeRequest.doctor_id,
            changeRequest.appointment_id,
            requestedTime,
            changeRequest.duration_minutes,
          ],
        );
        if (conflict.rowCount) {
          await client.query('ROLLBACK');
          transactionOpen = false;
          return res.status(409).json({ error: 'That slot has been booked since the owner requested it. Decline the request so they can choose another time.' });
        }
        await client.query(
          `UPDATE appointments
           SET scheduled_at = $2, updated_by = $3, updated_at = now()
           WHERE id = $1 AND status = 'confirmed'`,
          [changeRequest.appointment_id, requestedTime, req.user.id],
        );
      }

      await client.query(
        `UPDATE appointment_change_requests
         SET status = 'approved', decided_by = $2, decided_at = now()
         WHERE id = $1`,
        [changeRequest.id, req.user.id],
      );
    } else {
      await client.query(
        `UPDATE appointment_change_requests
         SET status = 'declined', decided_by = $2, decided_at = now()
         WHERE id = $1`,
        [changeRequest.id, req.user.id],
      );
      const requestText = changeRequest.request_type === 'cancel' ? 'cancellation' : 'reschedule';
      await insertAppointmentChangeActivity(client, {
        actorId: req.user.id,
        appointmentId: changeRequest.appointment_id,
        recipientOwnerId: changeRequest.owner_id,
        eventType: 'appointment_change_declined',
        title: `Appointment ${requestText} request declined`,
        detail: `${changeRequest.pet_name} · ${changeRequest.service_id}`,
      });
    }

    await client.query('COMMIT');
    transactionOpen = false;
    return res.json({ request: { id: changeRequest.id, status: decision === 'approve' ? 'approved' : 'declined' } });
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Appointment change decision rollback failed.', {
          code: rollbackError.code ?? 'ROLLBACK_FAILED',
        });
      }
    }
    if (error.code === '23505') {
      return res.status(409).json({ error: 'That time was just booked. The appointment change was not applied.' });
    }
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/staff/doctors', requireClinicalStaff, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT id, full_name, specialization
     FROM users
     WHERE role = 'doctor' AND status = 'active'
     ORDER BY full_name ASC`,
  );
  res.json({
    doctors: result.rows.map((row) => ({
      id: row.id,
      fullName: row.full_name,
      specialization: row.specialization,
    })),
  });
}));

app.get('/api/staff/appointments/availability', requireClinicalStaff, asyncRoute(async (req, res) => {
  const { date, serviceId } = req.query;
  const requestedDoctorId = req.user.role === 'doctor' ? req.user.id : req.query.doctorId;
  const service = appointmentServices.get(serviceId);
  if (!validDateOnly(date)) return res.status(400).json({ error: 'Choose a valid revisit date.' });
  if (!service) return res.status(400).json({ error: 'Choose a valid clinic service.' });
  if (typeof requestedDoctorId !== 'string' || !/^[0-9a-f-]{36}$/i.test(requestedDoctorId)) {
    return res.status(400).json({ error: 'Choose an active veterinarian.' });
  }
  const serviceSetting = await pool.query(
    'SELECT is_enabled FROM clinic_services WHERE service_id = $1',
    [serviceId],
  );
  if (!serviceSetting.rows[0]?.is_enabled) {
    return res.status(400).json({ error: 'This clinic service is currently unavailable for booking.' });
  }

  const dayStart = new Date(`${date}T00:00:00+08:00`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const weekdayName = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Manila',
    weekday: 'short',
  }).format(dayStart);
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayName);
  const doctorsResult = await pool.query(
    `SELECT u.id, COALESCE(a.weekday, $1)::smallint AS weekday,
            COALESCE(a.is_available, $1 BETWEEN 1 AND 6) AS is_available,
            COALESCE(a.starts_at, '08:00'::time) AS starts_at,
            COALESCE(a.ends_at, '18:00'::time) AS ends_at
     FROM users u
     LEFT JOIN doctor_availability a ON a.doctor_id = u.id AND a.weekday = $1
     WHERE u.id = $2 AND u.role = 'doctor' AND u.status = 'active'`,
    [weekday, requestedDoctorId],
  );
  if (!doctorsResult.rowCount) return res.status(400).json({ error: 'Choose an active veterinarian.' });
  const appointmentsResult = await pool.query(
    `SELECT doctor_id, scheduled_at, duration_minutes
     FROM appointments
     WHERE doctor_id = $1 AND status IN ('pending', 'confirmed')
       AND scheduled_at < $3::timestamptz
       AND scheduled_at + (duration_minutes * interval '1 minute') > $2::timestamptz`,
    [requestedDoctorId, dayStart, dayEnd],
  );
  return res.json({
    times: availableAppointmentTimes(
      date,
      service.durationMinutes,
      doctorsResult.rows,
      appointmentsResult.rows,
      requestedDoctorId,
    ),
  });
}));

app.get('/api/staff/patients', requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT p.id, p.name, p.species, p.breed, p.date_of_birth, p.created_at,
            o.full_name AS owner_name, o.email AS owner_email, o.phone AS owner_phone,
            MAX(a.scheduled_at) FILTER (
      WHERE a.status IN ('confirmed', 'completed') AND a.scheduled_at <= now()
            ) AS last_visit
     FROM pets p
     JOIN users o ON o.id = p.owner_id
     JOIN appointments a ON a.pet_id = p.id AND a.status IN ('pending', 'confirmed', 'completed')
     WHERE ($1 = 'admin' OR a.doctor_id = $2)
     GROUP BY p.id, o.id
     ORDER BY MAX(a.scheduled_at) FILTER (
       WHERE a.status IN ('confirmed', 'completed') AND a.scheduled_at <= now()
     ) DESC NULLS LAST, p.name ASC`,
    [req.user.role, req.user.id],
  );
  res.json({
    patients: result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      species: row.species,
      breed: row.breed,
      dateOfBirth: row.date_of_birth,
      createdAt: row.created_at,
      ownerName: row.owner_name,
      ownerEmail: row.owner_email,
      ownerPhone: row.owner_phone,
      lastVisit: row.last_visit,
    })),
  });
}));

app.get('/api/staff/clinical-records', requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
        `SELECT r.id, r.pet_id AS "petId", r.appointment_id AS "appointmentId",
          r.record_type AS "recordType", r.summary, r.diagnosis, r.treatment,
          r.follow_up_at AS "followUpAt", r.follow_up_type AS "followUpType",
          r.follow_up_medicine_name AS "followUpMedicineName",
          r.follow_up_medicine_dose AS "followUpMedicineDose",
          r.follow_up_medicine_instructions AS "followUpMedicineInstructions",
          r.follow_up_completed_at AS "followUpCompletedAt", r.created_at AS "createdAt",
          p.name AS "petName", p.species, o.full_name AS "ownerName",
          d.full_name AS "doctorName"
     FROM clinical_records r
     JOIN pets p ON p.id = r.pet_id
     JOIN users o ON o.id = p.owner_id
     JOIN users d ON d.id = r.doctor_id
     WHERE ($1 = 'admin' OR r.doctor_id = $2)
     ORDER BY r.created_at DESC
     LIMIT 500`,
    [req.user.role, req.user.id],
  );
  res.json({ records: result.rows });
}));

app.post('/api/staff/clinical-records', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const petId = body.petId;
  const recordType = typeof body.recordType === 'string' ? body.recordType.trim() : '';
  const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
  const diagnosis = typeof body.diagnosis === 'string' ? body.diagnosis.trim() : '';
  const treatment = typeof body.treatment === 'string' ? body.treatment.trim() : '';
  const followUpAt = body.followUpAt || null;
  if (typeof petId !== 'string' || !/^[0-9a-f-]{36}$/i.test(petId)) {
    return res.status(400).json({ error: 'Choose a patient profile.' });
  }
  if (!validText(recordType, 60) || !validText(summary, 3000)) {
    return res.status(400).json({ error: 'Enter a record type and summary.' });
  }
  if (diagnosis.length > 2000 || treatment.length > 3000) {
    return res.status(400).json({ error: 'Diagnosis or treatment details are too long.' });
  }
  if (followUpAt !== null && !validDateOnly(followUpAt)) {
    return res.status(400).json({ error: 'Enter a valid follow-up date.' });
  }
  const pet = await staffPetAccess(req, petId);
  if (!pet) return res.status(404).json({ error: 'That patient is not linked to your clinic schedule.' });
  const doctorId = req.user.role === 'doctor' ? req.user.id : body.doctorId;
  if (typeof doctorId !== 'string' || !/^[0-9a-f-]{36}$/i.test(doctorId)) {
    return res.status(400).json({ error: 'Choose the veterinarian responsible for this record.' });
  }
  const doctor = await pool.query(
    "SELECT id FROM users WHERE id = $1 AND role = 'doctor' AND status = 'active'",
    [doctorId],
  );
  if (!doctor.rowCount) return res.status(400).json({ error: 'Choose an active veterinarian.' });
  const result = await pool.query(
    `INSERT INTO clinical_records (id, pet_id, doctor_id, record_type, summary, diagnosis, treatment, follow_up_at, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $3)
     RETURNING id, pet_id AS "petId", appointment_id AS "appointmentId",
       record_type AS "recordType", summary, diagnosis, treatment,
     follow_up_at AS "followUpAt", follow_up_type AS "followUpType",
     follow_up_medicine_name AS "followUpMedicineName",
     follow_up_medicine_dose AS "followUpMedicineDose",
     follow_up_medicine_instructions AS "followUpMedicineInstructions",
       follow_up_completed_at AS "followUpCompletedAt", created_at AS "createdAt"`,
    [randomUUID(), petId, doctorId, recordType, summary, diagnosis, treatment, followUpAt],
  );
  return res.status(201).json({ record: result.rows[0] });
}));

app.get('/api/staff/lab-results', requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
        `SELECT l.id, l.pet_id AS "petId", l.appointment_id AS "appointmentId",
          l.test_name AS "testName", l.status, l.result_text AS "resultText",
          l.reason, l.expected_at AS "expectedAt",
          l.requested_at AS "requestedAt", l.reviewed_at AS "reviewedAt",
          p.name AS "petName", p.species, o.full_name AS "ownerName"
     FROM lab_results l
     JOIN pets p ON p.id = l.pet_id
     JOIN users o ON o.id = p.owner_id
     WHERE ($1 = 'admin' OR l.doctor_id = $2)
     ORDER BY l.requested_at DESC
     LIMIT 500`,
    [req.user.role, req.user.id],
  );
  res.json({ labResults: result.rows });
}));

app.post('/api/staff/lab-results', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const { petId, testName, reason, expectedAt, appointmentId = null } = body;
  const expectedDate = typeof expectedAt === 'string' ? Date.parse(expectedAt) : Number.NaN;
  if (
    typeof petId !== 'string'
    || !/^[0-9a-f-]{36}$/i.test(petId)
    || !validText(testName, 120)
    || !validText(reason, 2000)
    || !Number.isFinite(expectedDate)
    || expectedDate <= Date.now()
  ) {
    return res.status(400).json({ error: 'Choose a patient, enter the test and reason, and select a future test date.' });
  }
  const pet = await staffPetAccess(req, petId);
  if (!pet) return res.status(404).json({ error: 'That patient is not linked to your clinic schedule.' });
  if (appointmentId !== null && (typeof appointmentId !== 'string' || !/^[0-9a-f-]{36}$/i.test(appointmentId))) {
    return res.status(400).json({ error: 'Choose a valid appointment.' });
  }
  const result = await pool.query(
    `INSERT INTO lab_results (id, pet_id, doctor_id, appointment_id, test_name, reason, expected_at, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $3)
     RETURNING id`,
    [randomUUID(), petId, req.user.id, appointmentId, testName.trim(), reason.trim(), new Date(expectedDate).toISOString()],
  );
  const labResult = await pool.query(
    `SELECT l.id, l.pet_id AS "petId", l.appointment_id AS "appointmentId",
            l.test_name AS "testName", l.status, l.result_text AS "resultText",
            l.reason, l.expected_at AS "expectedAt",
            l.requested_at AS "requestedAt", l.reviewed_at AS "reviewedAt",
            p.name AS "petName", p.species, o.full_name AS "ownerName"
     FROM lab_results l
     JOIN pets p ON p.id = l.pet_id
     JOIN users o ON o.id = p.owner_id
     WHERE l.id = $1`,
    [result.rows[0].id],
  );
  return res.status(201).json({ labResult: labResult.rows[0] });
}));

app.patch('/api/staff/lab-results/:id', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const status = req.body?.status;
  const resultText = typeof req.body?.resultText === 'string' ? req.body.resultText.trim() : '';
  if (!['in_lab', 'ready'].includes(status) || resultText.length > 5000 || (status === 'ready' && !validText(resultText, 5000))) {
    return res.status(400).json({ error: 'Enter a valid lab status and include results before marking the test ready.' });
  }
  const updated = await pool.query(
    `UPDATE lab_results
     SET status = $2, result_text = $3, reviewed_at = NULL, updated_by = $6
     WHERE id = $1 AND status IN ('pending', 'in_lab', 'ready')
       AND ($4 = 'admin' OR doctor_id = $5)
     RETURNING id`,
    [req.params.id, status, resultText, req.user.role, req.user.id, req.user.id],
  );
  if (!updated.rowCount) return res.status(404).json({ error: 'That editable lab request was not found.' });
  const result = await pool.query(
    `SELECT l.id, l.pet_id AS "petId", l.appointment_id AS "appointmentId",
            l.test_name AS "testName", l.status, l.result_text AS "resultText",
            l.reason, l.expected_at AS "expectedAt",
            l.requested_at AS "requestedAt", l.reviewed_at AS "reviewedAt",
            p.name AS "petName", p.species, o.full_name AS "ownerName"
     FROM lab_results l
     JOIN pets p ON p.id = l.pet_id
     JOIN users o ON o.id = p.owner_id
     WHERE l.id = $1`,
    [req.params.id],
  );
  return res.json({ labResult: result.rows[0] });
}));

app.post('/api/staff/lab-results/:id/review', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `UPDATE lab_results
     SET status = 'reviewed', reviewed_at = now(), updated_by = $4
     WHERE id = $1 AND status = 'ready' AND ($2 = 'admin' OR doctor_id = $3)
    RETURNING id, status, reviewed_at AS "reviewedAt"`,
    [req.params.id, req.user.role, req.user.id, req.user.id],
  );
  if (!result.rowCount) return res.status(404).json({ error: 'That ready lab result was not found.' });
  return res.json({ labResult: result.rows[0] });
}));

app.get('/api/staff/follow-ups', requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
        `SELECT r.id, r.pet_id AS "petId", r.record_type AS "recordType",
          r.summary, r.created_at AS "recordCreatedAt", r.follow_up_at AS "followUpAt",
          COALESCE(r.follow_up_type, CASE WHEN r.follow_up_at IS NOT NULL THEN 'revisit' END) AS "followUpType",
          r.follow_up_medicine_name AS "medicineName",
          r.follow_up_medicine_dose AS "medicineDose",
          r.follow_up_medicine_instructions AS "medicineInstructions",
          a.id AS "appointmentId", a.scheduled_at AS "appointmentScheduledAt",
          a.status AS "appointmentStatus",
          p.name AS "petName", p.species, o.full_name AS "ownerName"
     FROM clinical_records r
     JOIN pets p ON p.id = r.pet_id
     JOIN users o ON o.id = p.owner_id
     LEFT JOIN appointments a ON a.id = r.appointment_id
     WHERE (r.follow_up_type IS NOT NULL OR r.follow_up_at IS NOT NULL)
       AND r.follow_up_completed_at IS NULL
       AND ($1 = 'admin' OR r.doctor_id = $2)
     ORDER BY r.follow_up_at ASC NULLS LAST, r.created_at DESC
     LIMIT 500`,
    [req.user.role, req.user.id],
  );
  res.json({ followUps: result.rows });
}));

app.post('/api/staff/follow-ups', requireSameOrigin, requireClinicalStaff, appointmentLimiter, asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const type = body.type;
  const petId = body.petId;
  const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
  if (!['medicine', 'revisit'].includes(type)) {
    return res.status(400).json({ error: 'Choose a medication recommendation or revisit appointment.' });
  }
  if (typeof petId !== 'string' || !/^[0-9a-f-]{36}$/i.test(petId)) {
    return res.status(400).json({ error: 'Choose a patient profile.' });
  }
  const maxSummary = type === 'revisit' ? 500 : 2000;
  if (!validText(summary, maxSummary)) {
    return res.status(400).json({ error: 'Enter a clear follow-up note.' });
  }
  const pet = await staffPetAccess(req, petId);
  if (!pet) return res.status(404).json({ error: 'That patient is not linked to your clinic schedule.' });

  const doctorId = req.user.role === 'doctor' ? req.user.id : body.doctorId;
  if (typeof doctorId !== 'string' || !/^[0-9a-f-]{36}$/i.test(doctorId)) {
    return res.status(400).json({ error: 'Choose the veterinarian responsible for this follow-up.' });
  }
  const doctor = await pool.query(
    "SELECT id FROM users WHERE id = $1 AND role = 'doctor' AND status = 'active'",
    [doctorId],
  );
  if (!doctor.rowCount) return res.status(400).json({ error: 'Choose an active veterinarian.' });

  if (type === 'medicine') {
    const medicineName = typeof body.medicineName === 'string' ? body.medicineName.trim() : '';
    const medicineDose = typeof body.medicineDose === 'string' ? body.medicineDose.trim() : '';
    const medicineInstructions = typeof body.medicineInstructions === 'string' ? body.medicineInstructions.trim() : '';
    if (
      !validText(medicineName, 200)
      || !validText(medicineDose, 200)
      || !validText(medicineInstructions, 2000)
    ) {
      return res.status(400).json({ error: 'Enter the medicine name, dose, and instructions.' });
    }
    const record = await pool.query(
      `INSERT INTO clinical_records (
         id, pet_id, doctor_id, record_type, summary, follow_up_type,
         follow_up_medicine_name, follow_up_medicine_dose, follow_up_medicine_instructions, updated_by
       ) VALUES ($1, $2, $3, 'Medication recommendation', $4, 'medicine', $5, $6, $7, $8)
       RETURNING id, pet_id AS "petId", record_type AS "recordType", summary,
         created_at AS "recordCreatedAt", follow_up_at AS "followUpAt",
         follow_up_type AS "followUpType", follow_up_medicine_name AS "medicineName",
         follow_up_medicine_dose AS "medicineDose",
         follow_up_medicine_instructions AS "medicineInstructions",
         NULL::text AS "appointmentId", NULL::timestamptz AS "appointmentScheduledAt",
         NULL::text AS "appointmentStatus"`,
      [randomUUID(), petId, doctorId, summary, medicineName, medicineDose, medicineInstructions, req.user.id],
    );
    return res.status(201).json({
      followUp: {
        ...record.rows[0],
        species: null,
        petName: pet.name,
        ownerName: '',
      },
    });
  }

  const serviceId = body.serviceId;
  const service = appointmentServices.get(serviceId);
  const scheduledAt = body.scheduledAt;
  if (!service) return res.status(400).json({ error: 'Choose a valid clinic service.' });
  if (!isValidAppointmentTime(scheduledAt, service.durationMinutes)) {
    return res.status(400).json({ error: 'Choose a future half-hour time within the next 90 days.' });
  }
  const serviceAvailability = await pool.query(
    'SELECT is_enabled FROM clinic_services WHERE service_id = $1',
    [serviceId],
  );
  if (!serviceAvailability.rows[0]?.is_enabled) {
    return res.status(400).json({ error: 'This clinic service is currently unavailable for booking.' });
  }

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const assignedDoctorId = await findBookableDoctor(
      client,
      scheduledAt,
      service.durationMinutes,
      doctorId,
    );
    if (!assignedDoctorId) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(409).json({ error: 'That veterinarian is unavailable or already has an overlapping appointment at the selected time.' });
    }
    const appointmentId = randomUUID();
    await client.query(
      `INSERT INTO appointments (
         id, owner_id, pet_id, pet_name, service_id, doctor_id, scheduled_at,
         duration_minutes, notes, status, request_source, updated_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', 'doctor_follow_up', $10)`,
      [
        appointmentId, pet.owner_id, petId, pet.name, serviceId, assignedDoctorId,
        scheduledAt, service.durationMinutes, summary, req.user.id,
      ],
    );
    const recordId = randomUUID();
    const record = await client.query(
      `INSERT INTO clinical_records (
         id, pet_id, doctor_id, appointment_id, record_type, summary,
         follow_up_at, follow_up_type, updated_by
       ) VALUES (
         $1, $2, $3, $4, 'Revisit recommendation', $5,
         ($6::timestamptz AT TIME ZONE 'Asia/Manila')::date, 'revisit', $7
       )
       RETURNING id, pet_id AS "petId", record_type AS "recordType", summary,
         created_at AS "recordCreatedAt", follow_up_at AS "followUpAt",
         follow_up_type AS "followUpType", ''::text AS "medicineName",
         ''::text AS "medicineDose", ''::text AS "medicineInstructions",
         appointment_id AS "appointmentId"`,
      [recordId, petId, assignedDoctorId, appointmentId, summary, scheduledAt, req.user.id],
    );
    await client.query('COMMIT');
    transactionOpen = false;
    return res.status(201).json({
      followUp: {
        ...record.rows[0],
        appointmentScheduledAt: scheduledAt,
        appointmentStatus: 'pending',
        species: null,
        petName: pet.name,
        ownerName: '',
      },
    });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK');
    if (error.code === '23505') {
      return res.status(409).json({ error: 'That time was just booked. Refresh the schedule and choose another slot.' });
    }
    throw error;
  } finally {
    client.release();
  }
}));

app.patch('/api/staff/follow-ups/:id/complete', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `UPDATE clinical_records
     SET follow_up_completed_at = now(), updated_by = $4, updated_at = now()
     WHERE id = $1 AND (follow_up_type IS NOT NULL OR follow_up_at IS NOT NULL)
       AND follow_up_completed_at IS NULL
       AND ($2 = 'admin' OR doctor_id = $3)
     RETURNING id, follow_up_completed_at AS "completedAt"`,
    [req.params.id, req.user.role, req.user.id, req.user.id],
  );
  if (!result.rowCount) return res.status(404).json({ error: 'That active follow-up was not found.' });
  return res.json({ followUp: result.rows[0] });
}));

app.get('/api/staff/conversations', requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
        `SELECT c.id, c.pet_id AS "petId", c.owner_id AS "ownerId",
          c.doctor_id AS "doctorId", p.name AS "petName",
          u.full_name AS "ownerName", c.updated_at AS "updatedAt",
          latest.body AS "latestMessage", latest.created_at AS "latestMessageAt",
          COALESCE(unread.count, 0)::integer AS "unreadCount"
     FROM doctor_conversations c
     JOIN pets p ON p.id = c.pet_id
     JOIN users u ON u.id = c.owner_id
     LEFT JOIN LATERAL (
       SELECT body, created_at FROM doctor_messages
       WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1
     ) latest ON true
     LEFT JOIN LATERAL (
       SELECT count(*) AS count FROM doctor_messages
       WHERE conversation_id = c.id AND sender_id <> $2 AND read_at IS NULL
     ) unread ON true
     WHERE ($1 = 'admin' OR c.doctor_id = $2)
     ORDER BY COALESCE(latest.created_at, c.updated_at) DESC
     LIMIT 200`,
    [req.user.role, req.user.id],
  );
  res.json({ conversations: result.rows });
}));

app.post('/api/staff/conversations', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const { petId, body } = req.body ?? {};
  if (typeof petId !== 'string' || !/^[0-9a-f-]{36}$/i.test(petId) || !validText(body, 2000)) {
    return res.status(400).json({ error: 'Choose a patient and enter a message.' });
  }
  const pet = await staffPetAccess(req, petId);
  if (!pet) return res.status(404).json({ error: 'That patient is not linked to your clinic schedule.' });
  if (req.user.role !== 'doctor') return res.status(400).json({ error: 'Choose a doctor account to start a conversation.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const conversation = await client.query(
      `INSERT INTO doctor_conversations (id, owner_id, doctor_id, pet_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (owner_id, doctor_id, pet_id)
       DO UPDATE SET updated_at = now()
       RETURNING id`,
      [randomUUID(), pet.owner_id, req.user.id, petId],
    );
    const message = await client.query(
      `INSERT INTO doctor_messages (id, conversation_id, sender_id, body)
       VALUES ($1, $2, $3, $4)
      RETURNING id, sender_id AS "senderId", body, created_at AS "createdAt", read_at AS "readAt"`,
      [randomUUID(), conversation.rows[0].id, req.user.id, body.trim()],
    );
    await client.query('COMMIT');
    return res.status(201).json({ conversationId: conversation.rows[0].id, message: message.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/staff/conversations/:id/messages', requireClinicalStaff, asyncRoute(async (req, res) => {
  const conversation = await pool.query(
    `SELECT id FROM doctor_conversations WHERE id = $1 AND ($2 = 'admin' OR doctor_id = $3)`,
    [req.params.id, req.user.role, req.user.id],
  );
  if (!conversation.rowCount) return res.status(404).json({ error: 'That conversation was not found.' });
  await pool.query(
    `UPDATE doctor_messages SET read_at = now()
     WHERE conversation_id = $1 AND sender_id <> $2 AND read_at IS NULL`,
    [req.params.id, req.user.id],
  );
  const result = await pool.query(
    `SELECT id, sender_id AS "senderId", body, created_at AS "createdAt", read_at AS "readAt"
     FROM doctor_messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
    [req.params.id],
  );
  res.json({ messages: result.rows });
}));

app.post('/api/staff/conversations/:id/messages', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const body = req.body?.body;
  if (!validText(body, 2000)) return res.status(400).json({ error: 'Enter a message up to 2,000 characters.' });
  const client = await pool.connect();
  try {
    const conversation = await client.query(
      `SELECT id FROM doctor_conversations WHERE id = $1 AND ($2 = 'admin' OR doctor_id = $3)`,
      [req.params.id, req.user.role, req.user.id],
    );
    if (!conversation.rowCount) return res.status(404).json({ error: 'That conversation was not found.' });
    const result = await client.query(
      `INSERT INTO doctor_messages (id, conversation_id, sender_id, body)
      VALUES ($1, $2, $3, $4)
      RETURNING id, sender_id AS "senderId", body, created_at AS "createdAt", read_at AS "readAt"`,
      [randomUUID(), req.params.id, req.user.id, body.trim()],
    );
    await client.query('UPDATE doctor_conversations SET updated_at = now() WHERE id = $1', [req.params.id]);
    return res.status(201).json({ message: result.rows[0] });
  } finally {
    client.release();
  }
}));

app.get('/api/staff/services', requireClinicalStaff, asyncRoute(async (_req, res) => {
  const result = await pool.query('SELECT service_id AS "serviceId", is_enabled AS "isEnabled", updated_at AS "updatedAt" FROM clinic_services ORDER BY service_id');
  res.json({ services: result.rows });
}));

app.patch('/api/staff/services/:id', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  if (!appointmentServices.has(req.params.id) || typeof req.body?.isEnabled !== 'boolean') {
    return res.status(400).json({ error: 'Choose a valid service and availability state.' });
  }
  const result = await pool.query(
    `UPDATE clinic_services SET is_enabled = $2, updated_by = $3, updated_at = now()
    WHERE service_id = $1
    RETURNING service_id AS "serviceId", is_enabled AS "isEnabled", updated_at AS "updatedAt"`,
    [req.params.id, req.body.isEnabled, req.user.id],
  );
  if (!result.rowCount) return res.status(404).json({ error: 'That service is not configured.' });
  res.json({ service: result.rows[0] });
}));

app.get('/api/staff/inventory', requireClinicalStaff, asyncRoute(async (_req, res) => {
  const result = await pool.query('SELECT product_id AS "productId", quantity, updated_by AS "updatedBy", updated_at AS "updatedAt" FROM inventory_stock ORDER BY product_id');
  res.json({ inventory: result.rows });
}));

app.put('/api/staff/inventory/:id', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const quantity = req.body?.quantity;
  if (!productCatalog.has(req.params.id) || !Number.isInteger(quantity) || quantity < 0 || quantity > 1000000) {
    return res.status(400).json({ error: 'Enter a valid product and stock quantity.' });
  }
  const result = await pool.query(
    `INSERT INTO inventory_stock (product_id, quantity, updated_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (product_id) DO UPDATE
       SET quantity = EXCLUDED.quantity, updated_by = EXCLUDED.updated_by, updated_at = now()
    RETURNING product_id AS "productId", quantity, updated_by AS "updatedBy", updated_at AS "updatedAt"`,
    [req.params.id, quantity, req.user.id],
  );
  res.json({ item: result.rows[0] });
}));

app.get('/api/staff/profile', requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, full_name AS "fullName", email, phone, specialization
     FROM users WHERE id = $1 AND role IN ('doctor', 'admin')`,
    [req.user.id],
  );
  res.json({ profile: result.rows[0] ?? null });
}));

app.patch('/api/staff/profile', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const fullName = req.body?.fullName;
  const phone = req.body?.phone;
  if (!validText(fullName, 120) || typeof phone !== 'string' || phone.trim().length > 32) {
    return res.status(400).json({ error: 'Enter a name and a valid phone number.' });
  }
  const result = await pool.query(
    `UPDATE users SET full_name = $2, phone = $3, updated_by = $4
     WHERE id = $1 AND role IN ('doctor', 'admin')
    RETURNING id, full_name AS "fullName", email, phone, specialization`,
    [req.user.id, fullName.trim(), phone.trim(), req.user.id],
  );
  res.json({ profile: result.rows[0] });
}));

app.get('/api/staff/availability', requireClinicalStaff, asyncRoute(async (req, res) => {
  await pool.query(
    `INSERT INTO doctor_availability (doctor_id, weekday, is_available)
     SELECT $1, day, day BETWEEN 1 AND 6 FROM generate_series(0, 6) AS day
     ON CONFLICT (doctor_id, weekday) DO NOTHING`,
    [req.user.id],
  );
  const result = await pool.query(
        `SELECT weekday, is_available AS "isAvailable", starts_at AS "startsAt",
          ends_at AS "endsAt", updated_at AS "updatedAt"
     FROM doctor_availability WHERE doctor_id = $1 ORDER BY weekday`,
    [req.user.id],
  );
  res.json({ availability: result.rows });
}));

app.put('/api/staff/availability', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const days = req.body?.days;
  if (!Array.isArray(days) || days.length !== 7) return res.status(400).json({ error: 'Provide availability for all seven weekdays.' });
  const validDays = days.every((day) => Number.isInteger(day.weekday) && day.weekday >= 0 && day.weekday <= 6
    && typeof day.isAvailable === 'boolean'
    && typeof day.startsAt === 'string' && /^\d{2}:\d{2}$/.test(day.startsAt)
    && typeof day.endsAt === 'string' && /^\d{2}:\d{2}$/.test(day.endsAt)
    && day.startsAt < day.endsAt);
  if (!validDays || new Set(days.map((day) => day.weekday)).size !== 7) {
    return res.status(400).json({ error: 'Enter valid, unique hours for each weekday.' });
  }
  const confirmedAppointments = await pool.query(
    `SELECT scheduled_at, duration_minutes
     FROM appointments
     WHERE doctor_id = $1 AND status = 'confirmed' AND scheduled_at > now()`,
    [req.user.id],
  );
  const conflicts = confirmedAppointments.rows.filter((appointment) => {
    const weekdayName = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Manila',
      weekday: 'short',
    }).format(appointment.scheduled_at);
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayName);
    const day = days.find((item) => item.weekday === weekday);
    return !day || !isWithinDoctorAvailability(
      appointment.scheduled_at.toISOString(),
      appointment.duration_minutes,
      {
        weekday: day.weekday,
        is_available: day.isAvailable,
        starts_at: day.startsAt,
        ends_at: day.endsAt,
      },
    );
  });
  if (conflicts.length > 0) {
    return res.status(409).json({
      error: 'These hours conflict with confirmed appointments. Resolve those appointments before saving the new availability.',
    });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const day of days) {
      await client.query(
        `INSERT INTO doctor_availability (doctor_id, weekday, is_available, starts_at, ends_at, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (doctor_id, weekday) DO UPDATE
           SET is_available = EXCLUDED.is_available, starts_at = EXCLUDED.starts_at,
               ends_at = EXCLUDED.ends_at, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [req.user.id, day.weekday, day.isAvailable, day.startsAt, day.endsAt, req.user.id],
      );
    }
    await client.query('COMMIT');
    return res.json({ availability: days });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/staff/preferences', requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `INSERT INTO doctor_preferences (doctor_id) VALUES ($1)
     ON CONFLICT (doctor_id) DO UPDATE SET doctor_id = EXCLUDED.doctor_id
    RETURNING notification_settings AS "notificationSettings", updated_at AS "updatedAt"`,
    [req.user.id],
  );
  res.json({ preferences: result.rows[0] });
}));

app.put('/api/staff/preferences', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const settings = req.body?.notificationSettings;
  const keys = ['appointmentRequests', 'followUpReminders', 'labResults', 'inventoryAlerts'];
  if (!settings || typeof settings !== 'object' || keys.some((key) => typeof settings[key] !== 'boolean')) {
    return res.status(400).json({ error: 'Provide all notification preferences.' });
  }
  const result = await pool.query(
    `INSERT INTO doctor_preferences (doctor_id, notification_settings)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (doctor_id) DO UPDATE
       SET notification_settings = EXCLUDED.notification_settings, updated_at = now()
    RETURNING notification_settings AS "notificationSettings", updated_at AS "updatedAt"`,
    [req.user.id, JSON.stringify(Object.fromEntries(keys.map((key) => [key, settings[key]])))],
  );
  res.json({ preferences: result.rows[0] });
}));

app.get('/api/staff/orders', requireClinicalStaff, asyncRoute(async (_req, res) => {
  await processExpiredPendingOrders();
  const result = await pool.query(
        `SELECT o.id, o.status, o.payment_method AS "paymentMethod",
          o.fulfillment_method AS "fulfillmentMethod",
          o.delivery_address AS "deliveryAddress", o.contact_phone AS "contactPhone",
          o.total_amount AS "totalAmount", o.created_at AS "createdAt",
          u.full_name AS "customerName",
            COALESCE(json_agg(json_build_object(
              'productId', i.product_id, 'productName', i.product_name,
              'quantity', i.quantity, 'unitPrice', i.unit_price
            )) FILTER (WHERE i.id IS NOT NULL), '[]'::json) AS items
     FROM orders o
     JOIN users u ON u.id = o.owner_id
     LEFT JOIN order_items i ON i.order_id = o.id
     GROUP BY o.id, u.id
     ORDER BY o.created_at DESC
     LIMIT 500`,
  );
  res.json({ orders: result.rows });
}));

app.patch('/api/staff/orders/:id/status', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const nextStatus = req.body?.status;
  const allowedStatuses = ['pending', 'confirmed', 'preparing', 'ready_for_pickup', 'out_for_delivery', 'completed', 'cancelled'];
  if (!allowedStatuses.includes(nextStatus)) {
    return res.status(400).json({ error: 'Choose a valid order status.' });
  }

  await processExpiredPendingOrders();
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const currentResult = await client.query(
      'SELECT id, status, fulfillment_method, stock_reserved FROM orders WHERE id = $1 FOR UPDATE',
      [req.params.id],
    );
    const current = currentResult.rows[0];
    if (!current) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(404).json({ error: 'Order not found.' });
    }

    if (!canTransitionOrderStatus(current.status, nextStatus, current.fulfillment_method)) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(409).json({ error: 'This order can no longer be moved to that status.' });
    }

    if (nextStatus === 'cancelled' && current.stock_reserved) {
      const itemsResult = await client.query(
        `SELECT product_id, SUM(quantity)::integer AS quantity
         FROM order_items
         WHERE order_id = $1
         GROUP BY product_id
         ORDER BY product_id`,
        [current.id],
      );
      for (const item of itemsResult.rows) {
        await client.query(
          `INSERT INTO inventory_stock (product_id, quantity)
           VALUES ($1, $2)
           ON CONFLICT (product_id) DO UPDATE
             SET quantity = inventory_stock.quantity + EXCLUDED.quantity, updated_at = now()`,
          [item.product_id, item.quantity],
        );
      }
    }

    const result = await client.query(
      `UPDATE orders
       SET status = $2,
           updated_by = $3,
           stock_reserved = CASE WHEN $2 = 'cancelled' THEN false ELSE stock_reserved END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, status`,
      [req.params.id, nextStatus, req.user.id],
    );
    await client.query('COMMIT');
    transactionOpen = false;
    refreshPendingOrderExpirySchedule();
    res.json({ order: result.rows[0] });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/staff/schedule', requireClinicalStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT a.id, a.pet_id, a.pet_name, p.species AS pet_species, p.breed AS pet_breed,
            a.service_id, a.doctor_id, a.scheduled_at, a.request_source,
            a.notes, a.status, a.created_at, o.full_name AS owner_name,
            o.email AS owner_email, o.phone AS owner_phone, d.full_name AS doctor_name
     FROM appointments a
     JOIN users o ON o.id = a.owner_id
     LEFT JOIN pets p ON p.id = a.pet_id
     LEFT JOIN users d ON d.id = a.doctor_id
     WHERE a.status IN ('pending', 'confirmed', 'completed')
       AND ($1 = 'admin' OR a.doctor_id = $2)
     ORDER BY
       CASE WHEN a.status = 'completed' THEN 1 ELSE 0 END,
       CASE WHEN a.status = 'completed' THEN a.scheduled_at END DESC NULLS LAST,
       CASE WHEN a.status <> 'completed' THEN a.scheduled_at END ASC NULLS LAST
     LIMIT 500`,
    [req.user.role, req.user.id],
  );
  res.json({ appointments: result.rows.map(appointmentDto) });
}));

app.post('/api/staff/appointments/:id/decision', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const decision = req.body?.decision;
  if (!['confirm', 'decline'].includes(decision)) {
    return res.status(400).json({ error: 'Choose confirm or decline for this appointment request.' });
  }
  const status = decision === 'confirm' ? 'confirmed' : 'declined';
  const doctorId = req.user.role === 'doctor' ? req.user.id : req.body?.doctorId ?? null;
  if (status === 'confirmed' && !doctorId) {
    return res.status(400).json({ error: 'Assign an active veterinarian before confirming this appointment.' });
  }
  if (status === 'confirmed') {
    const doctor = await pool.query(
      `SELECT id FROM users
       WHERE id = $1 AND role = 'doctor' AND status = 'active'`,
      [doctorId],
    );
    if (!doctor.rowCount) return res.status(400).json({ error: 'Choose an active veterinarian for this appointment.' });
  }
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const appointmentResult = await client.query(
      `SELECT id, doctor_id, scheduled_at, duration_minutes
       FROM appointments
       WHERE id = $1 AND status = 'pending' AND request_source = 'owner'
         AND ($2 = 'admin' OR doctor_id IS NULL OR doctor_id = $3)
       FOR UPDATE`,
      [req.params.id, req.user.role, req.user.id],
    );
    const appointment = appointmentResult.rows[0];
    if (!appointment) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(404).json({ error: 'That pending appointment request was not found or is assigned to another doctor.' });
    }

    if (status === 'confirmed') {
      if (!await doctorIsAvailable(doctorId, appointment.scheduled_at, appointment.duration_minutes)) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(409).json({ error: 'The veterinarian is no longer available at that time. Choose another appointment time or veterinarian.' });
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [doctorId]);
      const conflict = await client.query(
        `SELECT id FROM appointments
         WHERE doctor_id = $1 AND status IN ('pending', 'confirmed') AND id <> $2
           AND scheduled_at < $3::timestamptz + ($4::integer * interval '1 minute')
           AND scheduled_at + (duration_minutes * interval '1 minute') > $3::timestamptz
         LIMIT 1`,
        [doctorId, appointment.id, appointment.scheduled_at, appointment.duration_minutes],
      );
      if (conflict.rowCount) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(409).json({ error: 'That veterinarian has an overlapping confirmed visit. Choose another doctor or time.' });
      }
    }

    const result = await client.query(
      `UPDATE appointments
       SET status = $2,
           updated_by = $4,
           doctor_id = CASE WHEN $2 = 'confirmed' THEN $3 ELSE doctor_id END,
           updated_at = now()
       WHERE id = $1
       RETURNING id, status`,
      [appointment.id, status, doctorId, req.user.id],
    );
    await client.query('COMMIT');
    transactionOpen = false;
    return res.json({ appointment: { id: result.rows[0].id, status: result.rows[0].status } });
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Appointment decision rollback failed.', {
          code: rollbackError.code ?? 'ROLLBACK_FAILED',
        });
      }
    }
    if (error.code === '23505') {
      return res.status(409).json({ error: 'That time was just booked. Refresh the schedule and choose another slot.' });
    }
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/staff/appointments/:id/complete', requireSameOrigin, requireClinicalStaff, asyncRoute(async (req, res) => {
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const appointmentResult = await client.query(
      `SELECT id, status, scheduled_at
       FROM appointments
       WHERE id = $1 AND ($2 = 'admin' OR doctor_id = $3)
       FOR UPDATE`,
      [req.params.id, req.user.role, req.user.id],
    );
    const appointment = appointmentResult.rows[0];
    if (!appointment) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(404).json({ error: 'That appointment was not found or is assigned to another doctor.' });
    }
    if (!canCompleteAppointment(appointment.status, appointment.scheduled_at)) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(409).json({
        error: appointment.status !== 'confirmed'
          ? 'Only confirmed appointments can be completed.'
          : 'This appointment can be completed after its scheduled start time.',
      });
    }

    const result = await client.query(
      `UPDATE appointments
       SET status = 'completed', updated_by = $2, updated_at = now()
       WHERE id = $1
       RETURNING id, status`,
      [appointment.id, req.user.id],
    );
    await client.query('COMMIT');
    transactionOpen = false;
    return res.json({ appointment: result.rows[0] });
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Appointment completion rollback failed.', {
          code: rollbackError.code ?? 'ROLLBACK_FAILED',
        });
      }
    }
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/admin/activity', requireAdministrator, asyncRoute(async (req, res) => {
  const rawOffset = req.query.offset ?? '0';
  if (
    typeof rawOffset !== 'string'
    || !/^\d+$/.test(rawOffset)
    || !Number.isSafeInteger(Number(rawOffset))
  ) {
    return res.status(400).json({ error: 'Activity offset must be a non-negative integer.' });
  }
  const offset = Number(rawOffset);
  const pageSize = 150;
  const [events, unread] = await Promise.all([
    pool.query(
      `SELECT id, actor_name, actor_role, event_type, title, detail,
              entity_type, entity_id, created_at, admin_read_at AS read_at
       FROM activity_events
       ORDER BY (admin_read_at IS NULL) DESC, created_at DESC
       LIMIT $1 OFFSET $2`,
      [pageSize + 1, offset],
    ),
    pool.query(
      `SELECT count(*)::integer AS count
       FROM activity_events
       WHERE admin_read_at IS NULL`,
    ),
  ]);
  const hasMore = events.rows.length > pageSize;
  return res.json({
    events: events.rows.slice(0, pageSize).map(activityEventDto),
    unreadCount: unread.rows[0].count,
    hasMore,
    nextOffset: hasMore ? offset + pageSize : null,
  });
}));

app.post('/api/admin/activity/read', requireSameOrigin, requireAdministrator, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `UPDATE activity_events
     SET admin_read_at = now()
     WHERE admin_read_at IS NULL`,
  );
  return res.json({ markedRead: result.rowCount });
}));

app.post('/api/admin/activity/:id/read', requireSameOrigin, requireAdministrator, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `UPDATE activity_events
     SET admin_read_at = now()
     WHERE id = $1 AND admin_read_at IS NULL
     RETURNING id`,
    [req.params.id],
  );
  if (!result.rowCount) return res.status(404).json({ error: 'That unread activity was not found.' });
  return res.json({ markedRead: true });
}));

app.get('/api/admin/doctor-applications', requireAdministrator, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT id, full_name, email, phone, prc_license, specialization, created_at
     FROM users
     WHERE role = 'doctor' AND status = 'pending'
     ORDER BY created_at ASC`,
  );
  res.json({
    applications: result.rows.map((row) => ({
      id: row.id,
      fullName: row.full_name,
      email: row.email,
      phone: row.phone,
      prcLicense: row.prc_license,
      specialization: row.specialization,
      submittedAt: row.created_at,
    })),
  });
}));

app.post('/api/admin/doctor-applications/:id/approve', requireSameOrigin, requireAdministrator, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `UPDATE users
     SET status = 'active', updated_by = $2
     WHERE id = $1 AND role = 'doctor' AND status = 'pending'
     RETURNING id`,
    [req.params.id, req.user.id],
  );
  if (!result.rowCount) return res.status(404).json({ error: 'That pending doctor application was not found.' });
  return res.json({ approved: true });
}));

app.get('/api/admin/users', requireAdministrator, asyncRoute(async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
  const result = await pool.query(
    `SELECT u.id, u.full_name, u.email, u.role,
            (SELECT max(e.created_at) FROM activity_events e
             WHERE e.event_type = 'password_reset_requested' AND e.entity_id = u.id
               AND e.created_at > now() - interval '30 days'
               AND e.created_at > COALESCE(
                 (SELECT max(i.created_at) FROM activity_events i
                  WHERE i.event_type = 'password_reset_issued' AND i.entity_id = u.id),
                 '-infinity'::timestamptz
               )) AS reset_requested_at
     FROM users u
     WHERE u.role = ANY($1) AND u.status = 'active'
       AND ($2::text = '' OR u.full_name ILIKE $3 ESCAPE '\\' OR u.email ILIKE $3 ESCAPE '\\')
     ORDER BY reset_requested_at DESC NULLS LAST, u.full_name, u.id
     LIMIT 50`,
    [RESETTABLE_ROLES, query, pattern],
  );
  res.json({
    users: result.rows.map((row) => ({
      id: row.id,
      fullName: row.full_name,
      email: row.email,
      role: row.role,
      resetRequestedAt: row.reset_requested_at,
    })),
  });
}));

app.post('/api/admin/users/:id/password-reset', requireSameOrigin, requireAdministrator, asyncRoute(async (req, res) => {
  const { token, expiresAt } = createResetToken();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(
      `SELECT id, full_name, role FROM users
       WHERE id = $1 AND role = ANY($2) AND status = 'active'
       FOR UPDATE`,
      [req.params.id, RESETTABLE_ROLES],
    );
    if (!target.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'That active pet owner or doctor account was not found.' });
    }
    const user = target.rows[0];
    // Only the newest link works; issuing a new one retires any earlier unused link.
    await client.query(
      'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
      [user.id],
    );
    await client.query(
      'INSERT INTO password_reset_tokens (token_hash, user_id, created_by, expires_at) VALUES ($1, $2, $3, $4)',
      [hashToken(token), user.id, req.user.id, expiresAt],
    );
    await client.query(
      `INSERT INTO activity_events (
         id, actor_id, actor_name, actor_role, event_type, title, detail,
         entity_type, entity_id, admin_read_at
       ) VALUES ($1, $2, $3, 'admin', 'password_reset_issued', 'Password reset link issued', $4,
                 'account', $5, now())`,
      [randomUUID(), req.user.id, req.user.full_name, `Reset link issued for ${user.full_name}.`, user.id],
    );
    await client.query('COMMIT');
    res.set('Cache-Control', 'no-store');
    return res.status(201).json({
      token,
      expiresAt,
      user: { id: user.id, fullName: user.full_name, role: user.role },
    });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

const builtFrontend = path.join(frontendDirectory, 'index.html');
app.use(express.static(frontendDirectory, {
  index: false,
  maxAge: isProduction ? '1h' : 0,
  setHeaders(res, assetPath) {
    if (assetPath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found.' });
  }
  return res.sendFile(builtFrontend, (error) => {
    if (error) next(error);
  });
});

app.use((error, req, res, _next) => {
  console.error('API request failed.', { path: req.path, code: error.code ?? 'INTERNAL_ERROR' });
  if (res.headersSent) return;
  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Request body must contain valid JSON.' });
  }
  if (error.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body is too large.' });
  }
  if (!pool || error.message?.startsWith('Database is not configured')) {
    return res.status(503).json({ error: 'Authentication is unavailable. Configure DATABASE_URL for the backend.' });
  }
  if (typeof error.code === 'string' && (error.code.startsWith('08') || ['ECONNREFUSED', 'ETIMEDOUT', '57P01'].includes(error.code))) {
    return res.status(503).json({ error: 'The database is temporarily unavailable. Check the Neon connection and try again.' });
  }
  return res.status(500).json({ error: 'The request could not be completed. Please try again.' });
});

const port = Number(process.env.PORT ?? (isProduction ? 3000 : 3001));
app.listen(port, '0.0.0.0', () => {
  console.log(`MFC PET LIFE server listening on port ${port}. Database target fingerprint: ${databaseTargetFingerprint}.`);
  if (pool) {
    void processExpiredPendingOrders()
      .then((count) => {
        if (count > 0) console.info(`Automatically expired ${count} pending order(s).`);
      })
      .catch((error) => {
        console.error('Pending order expiry failed.', { code: error.code ?? 'INTERNAL_ERROR' });
      });
  }
});
