// Creates .env with random secrets (first run only), then creates the Admin
// account or updates it to match .env.
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { hashPassword, validateNewUser } from '../src/auth.js';
import { ENV_FILE, loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';

if (!existsSync(ENV_FILE)) {
  writeFileSync(
    ENV_FILE,
    `PORT=3000
SESSION_SECRET=${randomBytes(32).toString('hex')}

# Admin login. Edit these and run \`npm run setup\` again to change them.
ADMIN_NAME=Administrator
ADMIN_USERNAME=admin
ADMIN_PASSWORD=${randomBytes(9).toString('hex')}
`,
  );
  console.log('Created .env with a random Admin password.');
}

const { admin, dbFile } = loadConfig();
const problem = validateNewUser(admin);
if (problem) {
  console.error(`Fix the ADMIN_ values in .env: ${problem}`);
  process.exit(1);
}

const db = openDb(dbFile);
try {
  const passwordHash = await hashPassword(admin.password);
  const account = { fullName: admin.fullName, username: admin.username, passwordHash };
  const existing = db.getAdmin();
  if (existing) {
    db.updateUser({ id: existing.id, ...account });
    db.deleteUserSessions(existing.id);
    console.log(`Admin account "${admin.username}" updated.`);
  } else {
    db.createUser({ ...account, role: 'admin' });
    console.log(`Admin account "${admin.username}" created.`);
  }
  console.log('The Admin password is ADMIN_PASSWORD in the .env file.');
} catch (error) {
  if (error.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw error;
  console.error(`The username "${admin.username}" already belongs to a User. Pick another in .env.`);
  process.exitCode = 1;
} finally {
  db.close();
}
