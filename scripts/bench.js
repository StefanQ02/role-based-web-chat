// Compares this app's queries with the straightforward version (no indexes,
// whole history loaded every time) on the same data. Uses a temporary database.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';

const USERS = 200;
const MESSAGES = 200_000;

const dir = mkdtempSync(path.join(tmpdir(), 'chat-bench-'));
const db = openDb(path.join(dir, 'bench.db'));
const { raw } = db;

const admin = db.createUser({ fullName: 'Admin', username: 'admin', passwordHash: 'x', role: 'admin' });
raw.transaction(() => {
  for (let i = 0; i < USERS; i++) {
    db.createUser({ fullName: `User ${i}`, username: `user${i}`, passwordHash: 'x' });
  }
  for (let i = 0; i < MESSAGES; i++) {
    const userId = admin.id + 1 + (i % USERS);
    const fromUser = i % (USERS * 2) < USERS;
    db.addMessage(fromUser ? userId : admin.id, fromUser ? admin.id : userId, `Message number ${i}`);
  }
})();

function median(runs, action) {
  const times = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    action(i);
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[Math.floor(runs / 2)];
}

const userAt = (i) => admin.id + 1 + (i % USERS);

const optimized = {
  'Open a conversation': median(500, (i) => db.getConversation(admin.id, userAt(i))),
  'Load the user list': median(200, () => db.listUsers()),
};

raw.exec('CREATE TABLE simple_messages AS SELECT *, NULL AS read_at FROM messages');
const history = raw.prepare(`
  SELECT * FROM simple_messages
  WHERE (sender_id = @a AND receiver_id = @b) OR (sender_id = @b AND receiver_id = @a)
  ORDER BY created_at`);
const everyone = raw.prepare(`SELECT * FROM users WHERE role = 'user'`);
const last = raw.prepare(`
  SELECT * FROM simple_messages WHERE sender_id = @id OR receiver_id = @id ORDER BY created_at DESC LIMIT 1`);
const unread = raw.prepare(
  'SELECT COUNT(*) FROM simple_messages WHERE sender_id = @id AND read_at IS NULL');

const simple = {
  'Open a conversation': median(20, (i) => history.all({ a: admin.id, b: userAt(i) })),
  'Load the user list': median(3, () => {
    for (const { id } of everyone.all()) {
      last.get({ id });
      unread.get({ id });
    }
  }),
};

console.log(`${MESSAGES.toLocaleString('en')} messages, ${USERS} users (median times)`);
console.table(
  Object.fromEntries(
    Object.keys(optimized).map((name) => [name, {
      'Simple (ms)': Number(simple[name].toFixed(3)),
      'This app (ms)': Number(optimized[name].toFixed(3)),
      'Times faster': Math.round(simple[name] / optimized[name]),
    }]),
  ),
);

db.close();
rmSync(dir, { recursive: true, force: true });
