import { serve } from '@hono/node-server';
import { config } from './config.ts';
import { initDb } from './db/db.ts';
import { createApp } from './app.ts';
import { startScheduler } from './scheduler.ts';

initDb(config.databasePath);
const app = createApp();
startScheduler();
serve({ fetch: app.fetch, port: config.port, hostname: process.env.HOST ?? '0.0.0.0' }, (info) => {
  console.log(`Hobbs Financial (${config.appEnv}) listening on http://localhost:${info.port}`);
  if (config.isSandbox) console.log('SANDBOX MODE: all money is simulated.');
});
