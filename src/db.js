import Database from 'better-sqlite3';

export const PAGE_SIZE = 50;

const TABLES = `
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    full_name     TEXT NOT NULL,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    created_at    INTEGER NOT NULL,
    -- Kept up to date by addMessage, so the Admin's user list never has to
    -- search or count messages.
    last_message_id INTEGER,
    unread          INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS messages (
    id          INTEGER PRIMARY KEY,
    sender_id   INTEGER NOT NULL REFERENCES users(id),
    receiver_id INTEGER NOT NULL REFERENCES users(id),
    content     TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    sid        TEXT PRIMARY KEY,
    data       TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  ) WITHOUT ROWID;
`;

const INDEXES = `
  -- The database itself guarantees there is only ever one Admin.
  CREATE UNIQUE INDEX IF NOT EXISTS one_admin ON users(role) WHERE role = 'admin';

  -- Jump straight to one conversation, already sorted by message id.
  CREATE INDEX IF NOT EXISTS messages_conversation ON messages(sender_id, receiver_id, id);

  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
`;

/** Upgrades a database from the first version, which stored read_at per message. */
function upgrade(db) {
  const isOld = db.pragma('table_info(messages)').some((column) => column.name === 'read_at');
  if (!isOld) return;
  db.transaction(() => {
    db.exec(`
      ALTER TABLE users ADD COLUMN last_message_id INTEGER;
      ALTER TABLE users ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;

      UPDATE users SET last_message_id = m.last_id, unread = m.unread
      FROM (
        SELECT CASE WHEN s.role = 'user' THEN sender_id ELSE receiver_id END AS user_id,
               MAX(messages.id) AS last_id,
               SUM(s.role = 'user' AND read_at IS NULL) AS unread
        FROM messages JOIN users s ON s.id = sender_id
        GROUP BY user_id
      ) AS m
      WHERE users.id = m.user_id;

      DROP INDEX IF EXISTS messages_unread;
      ALTER TABLE messages DROP COLUMN read_at;
    `);
  })();
}

const MESSAGE_COLUMNS =
  'id, sender_id AS senderId, receiver_id AS receiverId, content, created_at AS createdAt';

export function openDb(file) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL'); // readers and the writer do not block each other
  db.pragma('synchronous = NORMAL'); // safe with WAL, avoids a disk sync per message
  db.pragma('foreign_keys = ON');
  db.exec(TABLES);
  upgrade(db);
  db.exec(INDEXES);

  // Statements are compiled once here and reused for every request.
  const q = {
    userById: db.prepare(
      'SELECT id, full_name AS fullName, username, role FROM users WHERE id = ?',
    ),
    credentials: db.prepare(
      'SELECT id, role, password_hash AS passwordHash FROM users WHERE username = ?',
    ),
    admin: db.prepare(`SELECT id, full_name AS fullName FROM users WHERE role = 'admin'`),
    insertUser: db.prepare(
      `INSERT INTO users (full_name, username, password_hash, role, created_at)
       VALUES (@fullName, @username, @passwordHash, @role, @createdAt)`,
    ),
    updateUser: db.prepare(
      `UPDATE users SET full_name = @fullName, username = @username, password_hash = @passwordHash
       WHERE id = @id`,
    ),
    setPassword: db.prepare('UPDATE users SET password_hash = ? WHERE id = ?'),
    listUsers: db.prepare(`
      SELECT u.id, u.full_name AS fullName, u.username, u.unread,
             substr(m.content, 1, 80) AS lastMessage, m.sender_id AS lastSenderId
      FROM users u LEFT JOIN messages m ON m.id = u.last_message_id
      WHERE u.role = 'user'
      ORDER BY u.last_message_id DESC, u.full_name COLLATE NOCASE
    `),
    insertMessage: db.prepare(
      `INSERT INTO messages (sender_id, receiver_id, content, created_at)
       VALUES (@senderId, @receiverId, @content, @createdAt)`,
    ),
    // Adds 1 to unread only when the User is the sender.
    noteMessage: db.prepare(
      `UPDATE users SET last_message_id = @id, unread = unread + (id = @senderId)
       WHERE id IN (@senderId, @receiverId) AND role = 'user'`,
    ),
    // Each half reads at most one page from the index, whatever the history size.
    conversation: db.prepare(`
      SELECT * FROM (
        SELECT ${MESSAGE_COLUMNS} FROM messages
        WHERE sender_id = @a AND receiver_id = @b AND id < @before ORDER BY id DESC LIMIT @limit)
      UNION ALL
      SELECT * FROM (
        SELECT ${MESSAGE_COLUMNS} FROM messages
        WHERE sender_id = @b AND receiver_id = @a AND id < @before ORDER BY id DESC LIMIT @limit)
      ORDER BY id DESC LIMIT @limit
    `),
    markRead: db.prepare('UPDATE users SET unread = 0 WHERE id = ? AND unread > 0'),
    getSession: db.prepare('SELECT data FROM sessions WHERE sid = ? AND expires_at > ?'),
    setSession: db.prepare(
      `INSERT INTO sessions (sid, data, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(sid) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at`,
    ),
    // Skips the write unless the expiry moved by more than 5 minutes.
    touchSession: db.prepare(
      'UPDATE sessions SET expires_at = @expires WHERE sid = @sid AND expires_at < @expires - 300000',
    ),
    deleteSession: db.prepare('DELETE FROM sessions WHERE sid = ?'),
    deleteUserSessions: db.prepare(`DELETE FROM sessions WHERE json_extract(data, '$.userId') = ?`),
    pruneSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
  };

  const addMessage = db.transaction((senderId, receiverId, content) => {
    const createdAt = Date.now();
    const { lastInsertRowid } = q.insertMessage.run({ senderId, receiverId, content, createdAt });
    const id = Number(lastInsertRowid);
    q.noteMessage.run({ id, senderId, receiverId });
    return { id, senderId, receiverId, content, createdAt };
  });

  return {
    raw: db,
    close: () => db.close(),

    getUser: (id) => q.userById.get(id),
    getCredentials: (username) => q.credentials.get(username),
    getAdmin: () => q.admin.get(),
    listUsers: () => q.listUsers.all(),
    createUser({ fullName, username, passwordHash, role = 'user' }) {
      const createdAt = Date.now();
      const { lastInsertRowid } = q.insertUser.run({
        fullName, username, passwordHash, role, createdAt,
      });
      return { id: Number(lastInsertRowid), fullName, username, role };
    },
    updateUser: (user) => q.updateUser.run(user),
    setPassword: (id, passwordHash) => q.setPassword.run(passwordHash, id),

    addMessage,
    /** One page of history, oldest first. Pass the oldest known id to page backwards. */
    getConversation(a, b, before = Number.MAX_SAFE_INTEGER) {
      const rows = q.conversation.all({ a, b, before, limit: PAGE_SIZE + 1 });
      const hasMore = rows.length > PAGE_SIZE;
      if (hasMore) rows.pop();
      return { messages: rows.reverse(), hasMore };
    },
    /** Marks everything this User sent to the Admin as read. */
    markRead: (userId) => q.markRead.run(userId),

    getSession: (sid) => q.getSession.get(sid, Date.now())?.data,
    setSession: (sid, data, expires) => q.setSession.run(sid, data, expires),
    touchSession: (sid, expires) => q.touchSession.run({ sid, expires }),
    deleteSession: (sid) => q.deleteSession.run(sid),
    deleteUserSessions: (userId) => q.deleteUserSessions.run(userId),
    pruneSessions: () => q.pruneSessions.run(Date.now()),
  };
}
