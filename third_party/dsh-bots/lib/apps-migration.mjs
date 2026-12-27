/**
 * Moving the apps of 0.22, a copy on every bot (`bot.apps`, keys included), to the team's apps of 0.23
 * (lib/app-store.mjs) and each bot's connections to them. Pure: the plan, not its doing.
 *
 * - Apps of one kind with the same fields and command become one app: three bots that had the same
 *   GitHub token share one GitHub app. Different fields make apps of their own, named after the bot
 *   they came from when two would read the same ("GitHub · Forge").
 * - An app keeps the id and server name it first had (its chat channel's pairings and threads are
 *   keyed by that id); a server name another app has already gets a number (`github-2`).
 * - An app that was on becomes a connection of its bot; one that was off is only added.
 * - A chat channel app (Telegram, Slack, …) goes to one bot: the first that had it on. A second bot
 *   with the same token was refused at runtime anyway ("one token can run in one place").
 *
 * @module @kadaliao/dsh-bots/lib/apps-migration
 */

import { MAX_CONNECTIONS, normalizeTeamApp, uniqueServerName } from './app-store.mjs';
import { newId, normalizeApp } from './store.mjs';

/** A plain object with its keys sorted, empty values left out, for comparing. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      const v = value[k];
      if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) continue;
      out[k] = canonical(typeof v === 'string' ? v.trim() : v);
    }
    return out;
  }
  return value;
}

/** What makes two bot apps the same app. */
const sameKey = (app) => JSON.stringify([app.template, canonical(app.values ?? {}), canonical(app.config ?? {})]);

/**
 * @param {{id: string, name?: string, apps?: object[]}[]} bots - the roster as 0.22 stored it
 * @param {{id: string, kind?: string}[]} entries - the app catalog (lib/apps.mjs), to tell chat channels
 * @returns {{apps: object[], connections: Record<string, {app: string}[]>}} the team's apps, and each bot's connections
 */
export function planAppsMigration(bots, entries) {
  const channelIds = new Set((entries ?? []).filter((e) => e.kind === 'channel').map((e) => e.id));
  /** @type {{app: object, from: object}[]} */
  const planned = [];
  const byKey = new Map();
  const ids = new Set();
  const servers = new Set();
  /** Channel app id → the bot it is connected to. */
  const channelOwner = new Map();
  const connections = {};
  for (const bot of bots ?? []) {
    const mine = [];
    for (const raw of Array.isArray(bot?.apps) ? bot.apps : []) {
      const old = normalizeApp(raw);
      if (!old) continue;
      const key = sameKey(old);
      let rec = byKey.get(key);
      if (!rec) {
        const id = old.id && !ids.has(old.id) ? old.id : newId('app');
        ids.add(id);
        const serverName = uniqueServerName(old.serverName, servers);
        servers.add(serverName);
        rec = { app: normalizeTeamApp({ ...old, id, serverName }), from: bot };
        byKey.set(key, rec);
        planned.push(rec);
      }
      if (old.enabled === false) continue;
      if (channelIds.has(old.template)) {
        if (channelOwner.has(rec.app.id) && channelOwner.get(rec.app.id) !== bot.id) continue;
        channelOwner.set(rec.app.id, bot.id);
      }
      if (!mine.some((c) => c.app === rec.app.id) && mine.length < MAX_CONNECTIONS) mine.push({ app: rec.app.id });
    }
    if (mine.length) connections[bot.id] = mine;
  }
  // Two apps that would read the same in the list: each says which bot it came from.
  const counts = new Map();
  for (const { app } of planned) counts.set(app.name, (counts.get(app.name) ?? 0) + 1);
  const names = new Set();
  for (const rec of planned) {
    if (counts.get(rec.app.name) > 1) {
      let name = `${rec.app.name} · ${rec.from?.name || rec.from?.handle || rec.app.serverName}`;
      if (names.has(name)) name = `${rec.app.name} · ${rec.app.serverName}`;
      rec.app = { ...rec.app, name: name.slice(0, 80) };
    }
    names.add(rec.app.name);
  }
  return { apps: planned.map((r) => r.app), connections };
}
