export function parseNeonConnectionString(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid PostgreSQL connection string.`);
  }

  const host = url.hostname.toLowerCase();
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  let username;
  let password;
  try {
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw new Error(`${label} contains invalid URL-encoded credentials.`);
  }

  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error(`${label} must use the postgres:// or postgresql:// scheme.`);
  }
  if (!host.endsWith('.neon.tech') || host.includes('-pooler.')) {
    throw new Error(`${label} must use a direct, unpooled Neon hostname ending in .neon.tech.`);
  }
  if (!username || !password || !database) {
    throw new Error(`${label} must include a database name, username, and password.`);
  }

  return {
    host,
    port: url.port || '5432',
    database,
    username,
    password,
    channelBinding: url.searchParams.get('channel_binding'),
  };
}

export function createLibpqEnvironment(connectionString, label, baseEnvironment = process.env) {
  const connection = parseNeonConnectionString(connectionString, label);
  const environment = { ...baseEnvironment };
  delete environment.DATABASE_URL;
  delete environment.BACKUP_DATABASE_URL;
  delete environment.RESTORE_DATABASE_URL;
  delete environment.ADMIN_BOOTSTRAP_PASSWORD;
  delete environment.USER_RESET_PASSWORD;
  environment.PGHOST = connection.host;
  environment.PGPORT = connection.port;
  environment.PGDATABASE = connection.database;
  environment.PGUSER = connection.username;
  environment.PGPASSWORD = connection.password;
  environment.PGSSLMODE = 'require';
  environment.PGCONNECT_TIMEOUT = '15';
  environment.PGAPPNAME = 'mfc-vet-backup';
  if (connection.channelBinding) {
    if (!['disable', 'prefer', 'require'].includes(connection.channelBinding)) {
      throw new Error(`${label} contains an unsupported channel_binding setting.`);
    }
    environment.PGCHANNELBINDING = connection.channelBinding;
  }
  return { environment, connection };
}
