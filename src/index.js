import { createChatServer } from './app.js';
import { loadConfig } from './config.js';
import { openDb } from './db.js';

const config = loadConfig();
const db = openDb(config.dbFile);

if (!config.sessionSecret || !db.getAdmin()) {
  console.error('Not set up yet. Run this first:  npm run setup');
  process.exit(1);
}

const { server, io } = createChatServer({ db, ...config });

server.on('error', (error) => {
  if (error.code !== 'EADDRINUSE') throw error;
  console.error(`Port ${config.port} is already in use. Change PORT in the .env file.`);
  process.exit(1);
});

server.listen(config.port, () => {
  console.log(`Chat is running at http://localhost:${config.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await io.close(); // also closes the HTTP server
    db.close();
    process.exit(0);
  });
}
