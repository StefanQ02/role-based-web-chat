# Role-Based Web Chat

A private web chat with two roles. Only the Admin can create accounts, and each
User can chat only with the Admin.

**Stack:** Node.js, Express, Socket.IO, SQLite, and plain HTML/CSS/JavaScript.

## Run it

Requires Node.js 22 or newer.

```
npm install
npm run setup
npm start
```

Open http://localhost:3000. The Admin username and password are in the `.env`
file that `npm run setup` creates.

To change the Admin login, edit `.env` and run `npm run setup` again.

To try both roles at once, log in as the Admin in a normal window and as a User
in a private window.

| Command | What it does |
|---|---|
| `npm run setup` | Creates `.env` and the Admin account, or updates the Admin to match `.env` |
| `npm start` | Starts the server |
| `npm run dev` | Starts the server and restarts it when code changes |
| `npm test` | Runs the automated tests |
| `npm run bench` | Compares query speed with a simple, unindexed version |

## Structure

```
src/
  index.js     starts the server
  app.js       pages, login, and the JSON API with role checks
  assets.js    compresses CSS/JavaScript at startup and prepares the pages
  sockets.js   live messaging and who may message whom
  auth.js      passwords, input validation, sessions
  db.js        tables, indexes, and every SQL query
  config.js    reads .env
views/         HTML pages, sent only to the matching role
public/        CSS and browser JavaScript
scripts/       setup and benchmark
test/          automated tests
data/          the SQLite database (created on first run, not in git)
```

## Database

- **users**: id, full_name, username, password_hash, role, created_at,
  last_message_id, unread
- **messages**: id, sender_id, receiver_id, content, created_at
- **sessions**: active logins

## Security

- The server checks the role on every request. A User's message route has no user
  id in it, so there is nothing to change to reach someone else's chat.
- The sender comes from the login session, never from the browser.
- Resetting a User's password logs them out everywhere.
- Passwords are stored as bcrypt hashes. Ten failed logins from one address in
  5 minutes block further attempts until those 5 minutes are up.
- Messages are displayed as plain text, so HTML or scripts in them do not run.
- Session cookies are `HttpOnly` and `SameSite`, and sockets from other websites
  are refused.

## Performance

- Indexes go straight to one conversation instead of scanning every message.
- History loads 50 messages at a time; scroll up for older ones.
- Each user row keeps its own unread count and last message, so the user list
  never searches or counts messages.
- CSS and JavaScript are compressed once at startup and cached by the browser
  until they change.
- New messages are pushed over WebSocket, so the browser never polls.

## Putting it online

Set `NODE_ENV=production` and run it behind one HTTPS reverse proxy. Login
cookies then work over HTTPS only.
