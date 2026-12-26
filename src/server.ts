import express from 'express';
import { openDatabase } from './db.js';
import { config } from './config.js';
import { createApp, startBackground } from './application.js';
import { mountAgent } from './agent/routes.js';

const ctx = openDatabase();
const app = createApp(ctx, (a) => {
  mountAgent(a, ctx);
  a.use(express.static(config.publicDir));
});
startBackground(ctx);
app.listen(config.port, () => console.log(`Twiggy listening on :${config.port}  (MCP at /mcp, API at /api)`));
