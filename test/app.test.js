import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Database from 'better-sqlite3';
import { io as connectClient } from 'socket.io-client';
import { createChatServer } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { openDb } from '../src/db.js';

const PASSWORD = 'correct-horse';
const sockets = [];
let db, chat, base, admin, ana, ben;

async function request(path, { cookie, body, method = body ? 'POST' : 'GET' } = {}) {
  const response = await fetch(base + path, {
    method,
    redirect: 'manual',
    headers: { ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  const isJson = response.headers.get('content-type')?.includes('json');
  return { status: response.status, headers: response.headers, data: isJson ? await response.json() : null };
}

async function login(username, password = PASSWORD) {
  const { status, headers, data } = await request('/api/login', { body: { username, password } });
  return { status, data, cookie: headers.get('set-cookie')?.split(';')[0] };
}

async function openSocket(cookie, extraHeaders = {}) {
  const socket = connectClient(base, {
    forceNew: true,
    reconnection: false,
    transports: ['websocket'],
    extraHeaders: { ...(cookie && { cookie }), ...extraHeaders },
  });
  sockets.push(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
}

const send = (socket, payload) => socket.timeout(2000).emitWithAck('message:send', payload);

before(async () => {
  db = openDb(':memory:');
  const passwordHash = await hashPassword(PASSWORD);
  admin = db.createUser({ fullName: 'The Admin', username: 'admin', passwordHash, role: 'admin' });
  chat = createChatServer({ db, sessionSecret: 'test-secret' });
  chat.server.listen(0);
  await once(chat.server, 'listening');
  base = `http://localhost:${chat.server.address().port}`;

  admin.cookie = (await login('admin')).cookie;
  const create = async (fullName, username) => {
    const { status, data } = await request('/api/users', {
      cookie: admin.cookie,
      body: { fullName, username, password: PASSWORD },
    });
    assert.equal(status, 201);
    return { ...data, cookie: (await login(username)).cookie };
  };
  ana = await create('Ana Cruz', 'ana@example.com');
  ben = await create('Ben Reyes', 'ben');
});

after(async () => {
  sockets.forEach((socket) => socket.disconnect());
  await chat.io.close();
  db.close();
});

test('login rejects bad credentials and sends each role to its own page', async () => {
  assert.equal((await login('admin', 'wrong')).status, 401);
  assert.equal((await login('nobody')).status, 401);
  assert.equal((await login('admin')).data.redirect, '/admin');
  assert.equal((await login('BEN')).data.redirect, '/chat');
});

test('pages redirect anyone who does not belong there', async () => {
  const location = async (path, cookie) => (await request(path, { cookie })).headers.get('location');
  assert.equal(await location('/admin'), '/');
  assert.equal(await location('/admin', ana.cookie), '/chat');
  assert.equal(await location('/chat', admin.cookie), '/admin');
  assert.equal((await request('/admin', { cookie: admin.cookie })).status, 200);
});

test('only the Admin can list or create users', async () => {
  const body = { fullName: 'Eve', username: 'eve', password: PASSWORD };
  assert.equal((await request('/api/users')).status, 401);
  assert.equal((await request('/api/users', { body })).status, 401);
  assert.equal((await request('/api/users', { cookie: ana.cookie })).status, 403);
  assert.equal((await request('/api/users', { cookie: ana.cookie, body })).status, 403);
  assert.equal((await request(`/api/users/${ben.id}/messages`, { cookie: ana.cookie })).status, 403);
});

test('new accounts are validated, unique and never become Admin', async () => {
  const create = (body) => request('/api/users', { cookie: admin.cookie, body });
  const valid = { fullName: 'Cara', username: 'cara', password: PASSWORD };
  assert.equal((await create({ ...valid, password: 'short' })).status, 400);
  assert.equal((await create({ ...valid, fullName: ' ' })).status, 400);
  assert.equal((await create({ ...valid, username: 'ANA@example.com' })).status, 409);
  const { data } = await create({ ...valid, role: 'admin' });
  assert.equal(db.getUser(data.id).role, 'user');
  assert.notEqual(db.getCredentials('cara').passwordHash, PASSWORD);
});

test('messages arrive live in both directions, only to the two people involved', async () => {
  const [a, u, other] = await Promise.all([admin, ana, ben].map((p) => openSocket(p.cookie)));
  let leaked = false;
  other.on('message:new', () => { leaked = true; });

  let incoming = once(a, 'message:new');
  assert.equal((await send(u, { content: '<b>Hello</b>' })).ok, true);
  let [message] = await incoming;
  assert.deepEqual([message.senderId, message.receiverId, message.content], [ana.id, admin.id, '<b>Hello</b>']);

  // Skip Ana's own echo, then wait for the reply.
  incoming = new Promise((resolve) => {
    u.on('message:new', (m) => m.senderId === admin.id && resolve(m));
  });
  assert.equal((await send(a, { to: ana.id, content: 'Hi Ana' })).ok, true);
  message = await incoming;
  assert.equal(message.content, 'Hi Ana');
  assert.equal(leaked, false);

  const { data } = await request('/api/messages', { cookie: (await login('ana@example.com')).cookie });
  assert.deepEqual(data.messages.map((m) => m.content), ['<b>Hello</b>', 'Hi Ana']);
  assert.equal((await request('/api/messages', { cookie: ben.cookie })).data.messages.length, 0);
});

test('Users cannot message other Users or fake the sender', async () => {
  const u = await openSocket(ana.cookie);
  assert.equal((await send(u, { to: ben.id, content: 'psst' })).ok, false);
  assert.equal((await send(u, { to: null, content: 'psst' })).ok, false);

  const { ok, id } = await send(u, { content: 'really Ana', senderId: ben.id });
  assert.equal(ok, true);
  const saved = db.raw.prepare('SELECT sender_id, receiver_id FROM messages WHERE id = ?').get(id);
  assert.deepEqual(saved, { sender_id: ana.id, receiver_id: admin.id });
});

test('invalid and excessive messages are rejected', async () => {
  const a = await openSocket(admin.cookie);
  assert.equal((await send(a, { to: ben.id, content: '   ' })).ok, false);
  assert.equal((await send(a, { to: ben.id, content: 'x'.repeat(2001) })).ok, false);
  assert.equal((await send(a, { to: 99999, content: 'hi' })).ok, false);
  assert.equal((await send(a, { to: admin.id, content: 'hi' })).ok, false);
  assert.equal((await send(a, undefined)).ok, false);

  const replies = await Promise.all(
    Array.from({ length: 25 }, (_, i) => send(a, { to: ben.id, content: `burst ${i}` })),
  );
  assert.equal(replies.filter((reply) => reply.ok).length, 20);
});

test('unread counts rise with new messages and clear when read', async () => {
  const unread = async () => {
    const { data } = await request('/api/users', { cookie: admin.cookie });
    return data.find((user) => user.id === ben.id).unread;
  };
  const [a, u] = await Promise.all([openSocket(admin.cookie), openSocket(ben.cookie)]);
  await send(u, { content: 'one' });
  await send(u, { content: 'two' });
  assert.equal(await unread(), 2);
  a.emit('message:read', { from: ben.id });
  await send(a, { to: ben.id, content: 'seen' }); // processed after the read event
  assert.equal(await unread(), 0);
});

test('history is paged without gaps or duplicates', async () => {
  const user = db.createUser({ fullName: 'Pager', username: 'pager', passwordHash: 'x' });
  for (let i = 0; i < 120; i++) {
    const pair = i % 3 ? [user.id, admin.id] : [admin.id, user.id];
    db.addMessage(...pair, String(i));
  }
  const seen = [];
  let query = '';
  for (;;) {
    const { data } = await request(`/api/users/${user.id}/messages${query}`, { cookie: admin.cookie });
    seen.unshift(...data.messages.map((m) => Number(m.content)));
    if (!data.hasMore) break;
    query = `?before=${data.messages[0].id}`;
  }
  assert.deepEqual(seen, Array.from({ length: 120 }, (_, i) => i));
});

test('sockets need a login and a same-origin page', async () => {
  await assert.rejects(openSocket(), /unauthorized/);
  await assert.rejects(openSocket(ana.cookie, { origin: 'http://evil.example' }));
});

test('logout ends the session and its live connection', async () => {
  const { cookie } = await login('ben');
  const socket = await openSocket(cookie);
  const closed = once(socket, 'disconnect');
  assert.equal((await request('/api/logout', { cookie, method: 'POST' })).status, 204);
  assert.equal((await closed)[0], 'io server disconnect');
  assert.equal((await request('/api/messages', { cookie })).status, 401);
});

test('only the Admin can reset a password, which logs that User out', async () => {
  const user = db.createUser({ fullName: 'Fay', username: 'fay', passwordHash: await hashPassword(PASSWORD) });
  const { cookie } = await login('fay');
  const reset = (id, as, password) =>
    request(`/api/users/${id}/password`, { cookie: as, body: { password } });

  assert.equal((await reset(user.id, ben.cookie, 'new-password')).status, 403);
  assert.equal((await reset(user.id, admin.cookie, 'short')).status, 400);
  assert.equal((await reset(admin.id, admin.cookie, 'new-password')).status, 404);

  const closed = once(await openSocket(cookie), 'disconnect');
  assert.equal((await reset(user.id, admin.cookie, 'new-password')).status, 204);
  assert.equal((await closed)[0], 'io server disconnect');
  assert.equal((await request('/api/messages', { cookie })).status, 401);
  assert.equal((await login('fay')).status, 401);
  assert.equal((await login('fay', 'new-password')).status, 200);
});

test('pages embed the user safely and every asset they link to is cacheable', async () => {
  const user = db.createUser({
    fullName: '</script><b>$& Gil', username: 'gil', passwordHash: await hashPassword(PASSWORD),
  });
  const { cookie } = await login('gil');
  const html = await (await fetch(`${base}/chat`, { headers: { cookie } })).text();
  const [, json] = html.match(/id="me-data">(.*?)<\/script>/);
  assert.equal(JSON.parse(json).fullName, '</script><b>$& Gil');
  assert.equal(JSON.parse(json).id, user.id);
  assert.doesNotMatch(html, /\{\{/);

  const links = [...html.matchAll(/"(\/assets\/[^"]+)"/g)].map((match) => match[1]);
  assert.ok(links.length >= 5);
  for (const link of links) {
    const response = await fetch(base + link);
    assert.equal(response.status, 200, link);
    assert.match(response.headers.get('cache-control'), /immutable/);
    assert.ok((await response.text()).length > 0);
  }
});

test('a database from the first version is upgraded without losing anything', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chat-upgrade-'));
  const file = path.join(dir, 'old.db');
  const old = new Database(file);
  old.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT NOT NULL,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'user')), created_at INTEGER NOT NULL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, sender_id INTEGER NOT NULL REFERENCES users(id),
      receiver_id INTEGER NOT NULL REFERENCES users(id), content TEXT NOT NULL,
      created_at INTEGER NOT NULL, read_at INTEGER);
    CREATE INDEX messages_unread ON messages(sender_id, receiver_id) WHERE read_at IS NULL;
    INSERT INTO users VALUES (1,'Admin','admin','h1','admin',1), (2,'Ana','ana','h2','user',1),
      (3,'Ben','ben','h3','user',1), (4,'Cy','cy','h4','user',1);
    INSERT INTO messages VALUES (1,2,1,'read',1,5), (2,2,1,'new',2,NULL), (3,2,1,'newer',3,NULL),
      (4,1,3,'to Ben',4,NULL);`);
  old.close();

  for (let run = 0; run < 2; run++) { // the second run checks it is not repeated
    const upgraded = openDb(file);
    assert.deepEqual(
      upgraded.listUsers().map((u) => [u.fullName, u.unread, u.lastMessage]),
      [['Ben', 0, 'to Ben'], ['Ana', 2, 'newer'], ['Cy', 0, null]],
    );
    assert.equal(upgraded.getConversation(1, 2).messages.length, 3);
    assert.equal(upgraded.getCredentials('ana').passwordHash, 'h2');
    upgraded.close();
  }
  rmSync(dir, { recursive: true });
});

test('repeated failed logins are blocked for 5 minutes at most', async () => {
  let response;
  for (let i = 0; i < 11; i++) {
    response = await request('/api/login', { body: { username: 'admin', password: 'wrong' } });
  }
  assert.equal(response.status, 429);
  const seconds = Number(response.headers.get('retry-after'));
  assert.ok(seconds > 0 && seconds <= 300, `retry-after was ${seconds}`);
});
