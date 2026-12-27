#!/usr/bin/env node
/**
 * Runs the push relay (relay.mjs). Settings come from the environment:
 *   RELAY_ORIGIN        its public address, default https://dshbots.cclsp.top
 *   RELAY_DB            the SQLite file, default ./data/relay.db
 *   HOST, PORT          where it listens, default 127.0.0.1:8792 (put it behind a TLS proxy)
 *   APNS_KEY_FILE, APNS_KEY_ID, APNS_TEAM_ID, APNS_TOPIC   Apple's token key (.p8) and the app's bundle id
 *   FCM_SERVICE_ACCOUNT the Firebase service account JSON file (Android)
 *   GETUI_APP_ID, GETUI_APP_KEY, GETUI_MASTER_SECRET   the Getui app (Android phones without Google services)
 */
import { createServer } from 'node:http';
import { createRelay } from './relay.mjs';

const env = (k, d = '') => process.env[k]?.trim() || d;
const relay = createRelay({
  origin: env('RELAY_ORIGIN', 'https://dshbots.cclsp.top'),
  db: env('RELAY_DB', './data/relay.db'),
  apns: { keyFile: env('APNS_KEY_FILE'), keyId: env('APNS_KEY_ID'), teamId: env('APNS_TEAM_ID', 'HMDAVG9B8J'), topic: env('APNS_TOPIC', 'com.kadaliao.dshbots') },
  fcm: { serviceAccountFile: env('FCM_SERVICE_ACCOUNT') },
  getui: { appId: env('GETUI_APP_ID'), appKey: env('GETUI_APP_KEY'), masterSecret: env('GETUI_MASTER_SECRET') },
});
const server = createServer(relay.handler);
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
const host = env('HOST', '127.0.0.1');
const port = Number(env('PORT', '8792'));
server.listen(port, host, () => console.log(`dsh-bots relay on http://${host}:${port}`));
const stop = () => server.close(() => (relay.close(), process.exit(0)));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
