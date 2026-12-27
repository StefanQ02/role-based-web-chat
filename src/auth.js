import bcrypt from 'bcryptjs';
import session from 'express-session';

const BCRYPT_ROUNDS = 10;
const SESSION_MS = 8 * 60 * 60 * 1000;

export const hashPassword = (password) => bcrypt.hash(password, BCRYPT_ROUNDS);

// Compared against when the username is unknown, so response time does not
// reveal which usernames exist.
const dummyHash = hashPassword('no-such-user');

export async function verifyLogin(db, username, password) {
  const user = db.getCredentials(username);
  const matches = await bcrypt.compare(password, user?.passwordHash ?? (await dummyHash));
  return user && matches ? user : null;
}

/** Returns an error message, or null when the input is valid. */
export function validateNewUser({ fullName, username, password }) {
  if (!fullName || fullName.length > 100) return 'Full name must be 1 to 100 characters.';
  if (!/^[A-Za-z0-9._%+@-]{3,254}$/.test(username)) {
    return 'Username or email must be at least 3 characters, using letters, numbers and . _ % + @ - only.';
  }
  return validatePassword(password);
}

export function validatePassword(password) {
  if (password.length < 8) return 'Password must be at least 8 characters.';
  // bcrypt ignores everything after 72 bytes.
  if (Buffer.byteLength(password) > 72) return 'Password is too long (72 bytes maximum).';
  return null;
}

/** Keeps sessions in SQLite so logins survive a server restart. */
class SqliteStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    db.pruneSessions();
    setInterval(() => db.raw.open && db.pruneSessions(), 60 * 60 * 1000).unref();
  }

  #run(callback, action) {
    let result;
    try {
      result = action();
    } catch (error) {
      return callback?.(error);
    }
    callback?.(null, result);
  }

  get(sid, callback) {
    this.#run(callback, () => {
      const data = this.db.getSession(sid);
      return data ? JSON.parse(data) : null;
    });
  }

  set(sid, data, callback) {
    this.#run(callback, () => {
      this.db.setSession(sid, JSON.stringify(data), Date.now() + SESSION_MS);
    });
  }

  touch(sid, _data, callback) {
    this.#run(callback, () => {
      this.db.touchSession(sid, Date.now() + SESSION_MS);
    });
  }

  destroy(sid, callback) {
    this.#run(callback, () => {
      this.db.deleteSession(sid);
    });
  }
}

export function createSessionMiddleware(db, secret, secure) {
  return session({
    name: 'chat.sid',
    secret,
    store: new SqliteStore(db),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure, maxAge: SESSION_MS },
  });
}
