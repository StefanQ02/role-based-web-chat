import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
export const ENV_FILE = path.join(ROOT, '.env');

export function loadConfig() {
  if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  const dataDir = path.join(ROOT, 'data');
  mkdirSync(dataDir, { recursive: true });

  return {
    port: Number(process.env.PORT) || 3000,
    dbFile: path.join(dataDir, 'chat.db'),
    sessionSecret: process.env.SESSION_SECRET,
    secure: process.env.NODE_ENV === 'production',
    admin: {
      fullName: (process.env.ADMIN_NAME || 'Administrator').trim(),
      username: (process.env.ADMIN_USERNAME || '').trim(),
      password: process.env.ADMIN_PASSWORD || '',
    },
  };
}
