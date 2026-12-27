import { createServer } from 'node:http';
import compression from 'compression';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { loadAssets, loadPage } from './assets.js';
import {
  createSessionMiddleware, hashPassword, validateNewUser, validatePassword, verifyLogin,
} from './auth.js';
import { attachSockets } from './sockets.js';

const HOME = { admin: '/admin', user: '/chat' };
const text = (value) => (typeof value === 'string' ? value : '');

/** Positive integer id, or null. */
const toId = (value) => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const requireRole = (role) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Please log in.' });
  if (req.user.role !== role) return res.status(403).json({ error: 'Not allowed.' });
  next();
};

export function createChatServer({ db, sessionSecret, secure = false }) {
  const app = express();
  const server = createServer(app);
  const sessions = createSessionMiddleware(db, sessionSecret, secure);
  const io = attachSockets(server, { db, sessions });
  const assets = loadAssets();

  app.disable('x-powered-by');
  app.disable('etag'); // nothing below is cached, so hashing each reply is wasted work
  if (secure) app.set('trust proxy', 1);

  app.use(
    helmet({
      // The app runs on plain http://localhost, so do not force https upgrades.
      contentSecurityPolicy: { directives: { upgradeInsecureRequests: secure ? [] : null } },
      strictTransportSecurity: secure,
    }),
  );
  // Assets come before sessions, so they never touch the database.
  app.use(assets.base, assets.serve);
  app.use(compression());
  app.use(express.json({ limit: '16kb' }));
  app.use(sessions);

  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    req.user = req.session.userId ? db.getUser(req.session.userId) : undefined;
    next();
  });

  // ---- Pages -------------------------------------------------------------

  /** Serves a page to the role it belongs to and sends everyone else home. */
  const page = (url, file) => {
    const render = loadPage(file, assets.base);
    app.get(url, (req, res) => {
      const home = HOME[req.user?.role] ?? '/';
      if (home !== url) return res.redirect(home);
      const me = req.user?.role === 'user' ? { ...req.user, admin: db.getAdmin() } : req.user;
      res.type('html').send(render(me));
    });
  };

  page('/', 'login.html');
  page('/admin', 'admin.html');
  page('/chat', 'chat.html');

  // ---- Login and logout --------------------------------------------------

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many failed logins. Try again in 15 minutes.' },
  });

  app.post('/api/login', loginLimiter, async (req, res, next) => {
    const user = await verifyLogin(db, text(req.body?.username).trim(), text(req.body?.password));
    if (!user) return res.status(401).json({ error: 'Incorrect username or password.' });

    // A fresh session id on login prevents session fixation.
    req.session.regenerate((error) => {
      if (error) return next(error);
      req.session.userId = user.id;
      req.session.save((saveError) => {
        if (saveError) return next(saveError);
        res.json({ redirect: HOME[user.role] });
      });
    });
  });

  app.post('/api/logout', (req, res, next) => {
    const sid = req.sessionID;
    req.session.destroy((error) => {
      if (error) return next(error);
      io.in(`session:${sid}`).disconnectSockets();
      res.clearCookie('chat.sid');
      res.sendStatus(204);
    });
  });

  // ---- Admin only --------------------------------------------------------

  app.use('/api/users', requireRole('admin'));

  app.param('userId', (req, res, next, value) => {
    const id = toId(value);
    const user = id && db.getUser(id);
    if (user?.role !== 'user') return res.status(404).json({ error: 'User not found.' });
    req.peerId = id;
    next();
  });

  app.get('/api/users', (req, res) => {
    res.json(db.listUsers());
  });

  app.post('/api/users', async (req, res) => {
    const input = {
      fullName: text(req.body?.fullName).trim(),
      username: text(req.body?.username).trim(),
      password: text(req.body?.password),
    };
    const problem = validateNewUser(input);
    if (problem) return res.status(400).json({ error: problem });

    const passwordHash = await hashPassword(input.password);
    try {
      const { id, fullName, username } = db.createUser({ ...input, passwordHash });
      res.status(201).json({ id, fullName, username, unread: 0 });
    } catch (error) {
      if (error.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw error;
      res.status(409).json({ error: 'That username or email is already taken.' });
    }
  });

  app.post('/api/users/:userId/password', async (req, res) => {
    const password = text(req.body?.password);
    const problem = validatePassword(password);
    if (problem) return res.status(400).json({ error: problem });

    db.setPassword(req.peerId, await hashPassword(password));
    // Anyone still using the old password is logged out everywhere.
    db.deleteUserSessions(req.peerId);
    io.in(`user:${req.peerId}`).disconnectSockets();
    res.sendStatus(204);
  });

  const sendHistory = (req, res) => {
    const before = req.query.before === undefined ? undefined : toId(req.query.before);
    if (before === null) return res.status(400).json({ error: 'Invalid "before" value.' });
    res.json(db.getConversation(req.user.id, req.peerId, before));
  };

  app.get('/api/users/:userId/messages', sendHistory);

  // ---- User only ---------------------------------------------------------

  // Takes no user id: a User's only possible conversation is with the Admin.
  app.get('/api/messages', requireRole('user'), (req, res) => {
    req.peerId = db.getAdmin().id;
    sendHistory(req, res);
  });

  // ---- Fallbacks ---------------------------------------------------------

  app.use((req, res) => res.status(404).json({ error: 'Not found.' }));

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) console.error(error);
    res.status(status).json({ error: status === 500 ? 'Something went wrong.' : 'Invalid request.' });
  });

  return { app, server, io };
}
