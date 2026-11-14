import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { openDatabase } from '../data/database.js';
import { loadEnvFile } from '../core/env.js';
import { reseedUnplayedRatings } from '../core/player-service.js';
import { createApiRouter } from './routes/api.js';
import { createPagesRouter } from './routes/pages.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export function createApp({ db, voiceMover } = {}) {
  loadEnvFile();
  const database = db ?? openDatabase(process.env.UNITEX_DB_PATH ?? path.join(ROOT, 'data', 'unitex.sqlite3'));
  reseedUnplayedRatings(database);
  const app = express();

  app.disable('x-powered-by');
  // Admin UI only: keep payloads small; no auth by design for local use
  // (documented in README). Increase hardening before exposing to a network.
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  app.use(express.static(path.join(ROOT, 'app', 'public'), { index: false }));
  app.use(createPagesRouter(database));
  app.use(createApiRouter(database, { voiceMover }));

  // JSON 404 / error handler (avoid leaking stack traces)
  app.use((req, res) => {
    res.status(404).json({ error: `not found: ${req.method} ${req.path}` });
  });
  app.use((error, _req, res, _next) => {
    console.error('[web] error:', error.message);
    res.status(error.status ?? 500).json({ error: error.message });
  });

  return { app, database };
}

export function startServer({ port } = {}) {
  const { app, database } = createApp();
  const resolvedPort = Number(port ?? process.env.UNITEX_WEB_PORT ?? 3000);
  const server = app.listen(resolvedPort, () => {
    console.log(`[web] UniteX import UI listening on http://localhost:${resolvedPort}`);
    console.log(`[web] database: ${process.env.UNITEX_DB_PATH ?? path.join(ROOT, 'data', 'unitex.sqlite3')}`);
  });
  return { server, database };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  startServer();
}
