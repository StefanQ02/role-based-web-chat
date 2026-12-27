import { Server } from 'socket.io';

export const MAX_MESSAGE_LENGTH = 2000;
const RATE_LIMIT = 20; // messages
const RATE_WINDOW_MS = 10_000;

function isSameOrigin(req) {
  const { origin, host } = req.headers;
  if (!origin) return true; // not a browser page
  return URL.canParse(origin) && new URL(origin).host === host;
}

export function attachSockets(server, { db, sessions }) {
  const io = new Server(server, {
    serveClient: false, // served pre-compressed by assets.js
    maxHttpBufferSize: 16 * 1024,
    // Stops other websites from opening a socket with a visitor's cookie.
    allowRequest: (req, callback) => callback(null, isSameOrigin(req)),
  });

  io.engine.use(sessions);

  io.use((socket, next) => {
    const { session, sessionID } = socket.request;
    const user = session?.userId && db.getUser(session.userId);
    if (!user) return next(new Error('unauthorized'));
    // Identity comes from the session. Nothing the browser sends can change it.
    socket.data = { user, sid: sessionID, windowStart: 0, sent: 0 };
    next();
  });

  /** Who this socket may talk to, or null when the target is not allowed. */
  function resolvePeer(user, target) {
    if (user.role === 'user') {
      const adminId = db.getAdmin().id;
      return target === undefined || target === adminId ? adminId : null;
    }
    const peer = Number.isSafeInteger(target) ? db.getUser(target) : undefined;
    return peer?.role === 'user' ? peer.id : null;
  }

  function isRateLimited(data) {
    const now = Date.now();
    if (now - data.windowStart > RATE_WINDOW_MS) {
      data.windowStart = now;
      data.sent = 0;
    }
    return ++data.sent > RATE_LIMIT;
  }

  io.on('connection', (socket) => {
    const { user, sid } = socket.data;
    // One room per person, so every open tab of theirs stays in sync.
    socket.join([`user:${user.id}`, `session:${sid}`]);

    // Drops events once the session has expired or been logged out.
    socket.use((_event, next) => {
      if (db.getSession(sid)) return next();
      socket.disconnect();
    });

    socket.on('message:send', (payload, ack) => {
      if (typeof ack !== 'function') return;
      const fail = (error) => ack({ ok: false, error });

      const content = typeof payload?.content === 'string' ? payload.content.trim() : '';
      if (!content) return fail('Message is empty.');
      if (content.length > MAX_MESSAGE_LENGTH) {
        return fail(`Message is too long (${MAX_MESSAGE_LENGTH} characters maximum).`);
      }
      const peerId = resolvePeer(user, payload.to);
      if (!peerId) return fail('You cannot message this person.');
      if (isRateLimited(socket.data)) return fail('You are sending messages too quickly.');

      try {
        // Saved first, delivered second: nothing is shown that is not stored.
        const message = db.addMessage(user.id, peerId, content);
        io.to(`user:${user.id}`).to(`user:${peerId}`).emit('message:new', message);
        ack({ ok: true, id: message.id });
      } catch (error) {
        console.error(error);
        fail('Message could not be saved.');
      }
    });

    // Only the Admin has unread counts.
    socket.on('message:read', (payload) => {
      const userId = user.role === 'admin' && resolvePeer(user, payload?.from);
      if (userId) db.markRead(userId);
    });
  });

  return io;
}
