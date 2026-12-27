/**
 * The apps of the whole team (Bots 0.23): every app added once, in `apps.json` beside the roster,
 * with its keys; a bot uses the ones it is connected to (`bot.connections`). Until 0.22 each bot kept
 * its own copy of every app in `bot.apps`, keys included (lib/apps-migration.mjs moves them here).
 *
 * An app here is the record a bot's app was (`{id, template, name, serverName, values, config}`):
 * `connectedApps` hands a bot its apps in that shape, so what runs them (lib/apps.mjs `mcpConfigFor`,
 * lib/channels.mjs) reads them as before. `serverName` is unique among all apps, so a bot can be
 * connected to two of one kind (`github`, `github-2`). A chat channel app (Telegram, Slack, …) is
 * connected to one bot at most: its token is that bot's identity in the chat.
 *
 * @module @kadaliao/dsh-bots/lib/app-store
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRET_MASK } from './channels.mjs';
import { MAX_CONNECTIONS, newId, normalizeApp, normalizeConnections, SERVER_RE } from './store.mjs';

export { MAX_CONNECTIONS, normalizeConnections };

/** Apps the team may add. */
export const MAX_APPS = 200;
/** An app as `apps.json` keeps it (a 0.22 bot app without its on/off switch), or null. */
export function normalizeTeamApp(a) {
  const app = normalizeApp(a);
  if (!app) return null;
  const { enabled: _enabled, ...rest } = app;
  // When its keys or settings last changed: a card asking to check a refused key goes by it.
  return Number.isFinite(a.changedAt) ? { ...rest, changedAt: a.changedAt } : rest;
}

/** `base`, or `base-2`, `base-3`… when one of `taken` has it; at most 32 characters. */
export function uniqueServerName(base, taken) {
  const root = String(base ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'app';
  let name = root;
  for (let n = 2; taken.has(name); n += 1) name = `${root.slice(0, 31 - String(n).length)}-${n}`;
  return name;
}

/** The apps `bot` is connected to, in its connections' order, as a 0.22 bot app (`enabled: true`). */
export function connectedApps(bot, apps) {
  const byId = new Map((apps ?? []).map((a) => [a.id, a]));
  return normalizeConnections(bot?.connections)
    .map((c) => byId.get(c.app))
    .filter(Boolean)
    .map((a) => ({ ...a, enabled: true }));
}

/** The bots connected to the app `appId`. */
export const botsUsing = (appId, bots) => (bots ?? []).filter((b) => normalizeConnections(b.connections).some((c) => c.app === appId));

/** Whether `entry` (the app's catalog entry) is a chat channel. */
const isChannelEntry = (entry) => entry?.kind === 'channel';
export const entryOf = (app, entries) => (entries ?? []).find((e) => e.id === app?.template) ?? null;
/** Whether `app` is a chat channel (Telegram, Slack, …). */
export const isChannelApp = (app, entries) => isChannelEntry(entryOf(app, entries));

/**
 * An app as the page may see it: every secret field of a catalog app, and every environment and
 * header value of a custom one, shown as SECRET_MASK. Saving the mask back keeps the stored value.
 */
export function maskApp(app, entries) {
  if (!app) return app;
  const entry = entryOf(app, entries);
  const out = { ...app };
  if (entry && !entry.custom) {
    const values = { ...(app.values ?? {}) };
    for (const f of entry.fields ?? []) if (f.kind === 'secret' && String(values[f.key] ?? '') !== '') values[f.key] = SECRET_MASK;
    out.values = values;
  }
  const config = app.config ?? {};
  if (config.env || config.headers) {
    const hide = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v) === '' ? '' : SECRET_MASK]));
    out.config = { ...config, ...(config.env ? { env: hide(config.env) } : {}), ...(config.headers ? { headers: hide(config.headers) } : {}) };
  }
  return out;
}

/** An app the page sent: a masked value keeps what `prev` (the stored app) has under that key, or is dropped. */
export function unmaskApp(input, prev) {
  if (!input || typeof input !== 'object') return input;
  const back = (o, before) => {
    if (!o || typeof o !== 'object') return o;
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      if (v !== SECRET_MASK) out[k] = v;
      else if (before && typeof before[k] === 'string' && before[k] !== '') out[k] = before[k];
    }
    return out;
  };
  const out = { ...input };
  if (input.values) out.values = back(input.values, prev?.values);
  if (input.config && typeof input.config === 'object') {
    out.config = { ...input.config };
    if (input.config.env) out.config.env = back(input.config.env, prev?.config?.env);
    if (input.config.headers) out.config.headers = back(input.config.headers, prev?.config?.headers);
  }
  return out;
}

/**
 * The team's apps under `dir` (`apps.json`), re-read when another process changed the file.
 * @param {string} dir
 */
export function createAppStore(dir) {
  const file = join(dir, 'apps.json');
  let state = { version: 0, apps: [] };
  let seen = -1;
  const listeners = new Set();
  const mtime = () => {
    try {
      return statSync(file).mtimeMs;
    } catch {
      return -1;
    }
  };
  function reload() {
    const now = mtime();
    if (now === seen) return;
    seen = now;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.apps)) {
        state = { ...parsed, version: Number(parsed.version) || 0, apps: parsed.apps.map(normalizeTeamApp).filter(Boolean) };
      }
    } catch {
      // No file yet: no apps.
    }
  }
  function write() {
    mkdirSync(dir, { recursive: true });
    state.version += 1;
    const tmp = `${file}.tmp`;
    // Apps carry keys and chat bot tokens: readable by this user only.
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
    seen = mtime();
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // A listener must not break a write.
      }
    }
  }
  reload();

  return {
    file,
    /** Whether `apps.json` is there (written once the 0.22 apps were moved in, even when there were none). */
    exists() {
      return mtime() !== -1;
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    list() {
      reload();
      return state.apps.slice();
    },
    get(id) {
      reload();
      return state.apps.find((a) => a.id === id);
    },
    /**
     * Add or change an app; returns the stored one. A new app whose server name is taken gets a
     * numbered one; renaming an app's server name to a taken one is an error.
     */
    save(input) {
      reload();
      const prev = input?.id ? state.apps.find((a) => a.id === input.id) : undefined;
      if (input?.id && !prev) throw new Error(`no app with id ${input.id}`);
      if (!prev && state.apps.length >= MAX_APPS) throw new Error(`at most ${MAX_APPS} apps`);
      const draft = { ...(prev ?? {}), ...(input ?? {}), id: prev?.id ?? newId('app') };
      if (!SERVER_RE.test(String(draft.serverName ?? ''))) {
        if (prev) throw new Error('a server name is letters, digits, - and _, at most 32');
        draft.serverName = uniqueServerName(draft.serverName || draft.template, new Set());
      }
      const taken = new Set(state.apps.filter((a) => a.id !== draft.id).map((a) => a.serverName));
      if (taken.has(draft.serverName)) {
        if (prev && prev.serverName !== draft.serverName) throw new Error(`the server name "${draft.serverName}" is taken`);
        draft.serverName = uniqueServerName(draft.serverName, taken);
      }
      const app = normalizeTeamApp(draft);
      if (!app) throw new Error('not an app');
      if (prev && JSON.stringify([prev.values, prev.config]) !== JSON.stringify([app.values, app.config])) app.changedAt = Date.now();
      if (prev) state.apps[state.apps.indexOf(prev)] = app;
      else state.apps.push(app);
      write();
      return app;
    },
    remove(id) {
      reload();
      const at = state.apps.findIndex((a) => a.id === id);
      if (at === -1) return undefined;
      const [gone] = state.apps.splice(at, 1);
      write();
      return gone;
    },
    /** Write the whole list at once (the move from 0.22), with a note of it. */
    init(apps, note = {}) {
      reload();
      state = { ...state, ...note, apps: (apps ?? []).map(normalizeTeamApp).filter(Boolean) };
      write();
    },
  };
}
