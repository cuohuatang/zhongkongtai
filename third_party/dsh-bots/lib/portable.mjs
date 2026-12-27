/**
 * Bots as a file: what `bots/export` writes and `bots/import` reads (one JSON document).
 *
 * It holds what makes a bot what it is: name, words, picture, model, switched-off tools, skills,
 * scheduled tasks and, when asked for, its own memory notes. It never holds what belongs to this
 * computer or gives access: conversations, app settings and keys, chat pairings, what the person allowed
 * for good, automatic approval. Apps are named only, so that the reader knows what to connect.
 *
 * A file may come from someone else, so reading trusts nothing in it: unknown fields are dropped,
 * lengths are capped, and what it cannot be is an error the person can read.
 */
import { looksSecret } from './memory.mjs';
import { HANDLE_RE } from './store.mjs';

export const PACK_FORMAT = 'dsh-bots';
export const PACK_VERSION = 1;
const MAX_PACK_BOTS = 200;
const MAX_PACK_SCHEDULES = 50;
const MAX_PACK_NOTES = 500;

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max).filter((x) => x && typeof x === 'object') : []);

/** Words that hold a key are left out whole; a known secret (`secrets`) wherever it stands. Returns [text, how many went]. */
export function withoutSecrets(text, secrets = []) {
  let n = 0;
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s !== 'string' || s.length < 8 || !out.includes(s)) continue;
    n += out.split(s).length - 1;
    out = out.split(s).join('<removed>');
  }
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, () => ((n += 1), '<removed>'));
  out = out.replace(/[^\s"'`,;()<>]+/g, (word) => (looksSecret(word) ? ((n += 1), '<removed>') : word));
  return [out, n];
}

/** `{provider, model, reasoningEffort?}` or null. */
const modelOf = (m) =>
  m && typeof m === 'object' && str(m.provider, 200) && str(m.model, 200)
    ? { provider: str(m.provider, 200), model: str(m.model, 200), ...(/^[a-z0-9_-]{1,32}$/.test(str(m.reasoningEffort, 40)) ? { reasoningEffort: m.reasoningEffort } : {}) }
    : null;

/**
 * The file for `bots`: `[{bot, picture?, skills, apps, schedules, notes}]`, with `teams` they are in.
 * @returns {{file: object, removed: number}} `removed`: how many keys were taken out of its words
 */
export function packBots({ bots, teams = [], secrets = [], version = '', now = Date.now() }) {
  let removed = 0;
  const say = (text) => {
    const [out, n] = withoutSecrets(text, secrets);
    removed += n;
    return out;
  };
  const file = {
    format: PACK_FORMAT,
    version: PACK_VERSION,
    exportedAt: new Date(now).toISOString(),
    ...(version ? { botsVersion: version } : {}),
    teams: teams.map((t) => ({ id: t.id, name: say(t.name), tagline: say(t.tagline), ...(t.color ? { color: t.color } : {}) })),
    bots: bots.map(({ bot, picture = '', skills = [], apps = [], schedules = [], notes = [] }) => ({
      name: bot.name,
      handle: bot.handle,
      ...(bot.role === 'primary' ? { dispatcher: true } : {}),
      ...(bot.team ? { team: bot.team } : {}),
      ...(bot.team && bot.lead ? { lead: true } : {}),
      avatar: { ...(bot.avatar?.text ? { text: bot.avatar.text } : {}), color: bot.avatar?.color ?? '', ...(picture ? { picture } : {}) },
      bio: say(bot.bio),
      persona: say(bot.persona),
      model: modelOf(bot.model),
      ...(modelOf(bot.fallbackModel) ? { fallbackModel: modelOf(bot.fallbackModel) } : {}),
      toolsOff: bot.tools?.deny ?? [],
      skills: skills.map((s) => ({ name: s.name, kind: s.kind, enabled: s.enabled !== false, description: say(s.description), ...(s.origin ? { origin: say(s.origin) } : {}), ...(s.content ? { content: say(s.content) } : {}) })),
      apps: apps.map((a) => ({ name: a.name, template: a.template })),
      schedules: schedules.map((s) => ({ title: say(s.title), prompt: say(s.prompt), timing: s.timing })),
      notes: notes.map((n) => ({ text: say(n.text), kind: n.kind, ...(n.until ? { until: n.until } : {}), ...(n.pinned ? { pinned: true } : {}) })),
    })),
  };
  return { file, removed };
}

/** Read such a file (the object, or its text). Throws in words for the person when it is not one. */
export function readPack(raw) {
  let p = raw;
  if (typeof raw === 'string') {
    try {
      p = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('this is not a file of bots: it is not JSON');
    }
  }
  if (!p || typeof p !== 'object' || p.format !== PACK_FORMAT || !Array.isArray(p.bots)) throw new Error('this is not a file of bots exported from Bots');
  if (!(Number(p.version) >= 1)) throw new Error('this file does not say which version it is');
  if (Number(p.version) > PACK_VERSION) throw new Error('this file comes from a newer version of Bots; update Bots first');
  if (p.bots.length > MAX_PACK_BOTS) throw new Error(`a file holds at most ${MAX_PACK_BOTS} bots`);
  const teams = list(p.teams, MAX_PACK_BOTS)
    .map((t) => ({ id: str(t.id, 40), name: str(t.name, 60).trim(), tagline: str(t.tagline, 300).trim(), ...(/^#[0-9a-f]{6}$/i.test(str(t.color, 7)) ? { color: t.color } : {}) }))
    .filter((t) => t.id && t.name);
  const known = new Set(teams.map((t) => t.id));
  const bots = list(p.bots, MAX_PACK_BOTS).map((b) => {
    const picture = str(b.avatar?.picture, 4_000_000);
    return {
      name: str(b.name, 60).trim() || 'Bot',
      handle: HANDLE_RE.test(str(b.handle, 40)) ? b.handle : '',
      dispatcher: b.dispatcher === true,
      ...(known.has(b.team) && b.dispatcher !== true ? { team: b.team, ...(b.lead === true ? { lead: true } : {}) } : {}),
      avatar: { kind: 'initials', text: str(b.avatar?.text, 8), color: str(b.avatar?.color, 40) },
      ...(/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(picture) ? { picture } : {}),
      bio: str(b.bio, 300),
      persona: str(b.persona, 20_000),
      model: modelOf(b.model),
      fallbackModel: modelOf(b.fallbackModel),
      toolsOff: (Array.isArray(b.toolsOff) ? b.toolsOff : []).filter((x) => typeof x === 'string' && x).slice(0, 200),
      skills: list(b.skills, 200)
        .map((s) => ({
          name: str(s.name, 80).trim(),
          kind: ['own', 'dsh', 'import'].includes(s.kind) ? s.kind : 'own',
          enabled: s.enabled !== false,
          description: str(s.description, 1000),
          content: str(s.content, 200_000),
          // Only an address on the web: a file never makes a bot read a folder of this computer.
          origin: /^https:\/\//i.test(str(s.origin, 500)) ? s.origin : '',
        }))
        .filter((s) => s.name && (s.kind === 'dsh' || s.content || s.origin)),
      apps: list(b.apps, 50).map((a) => ({ name: str(a.name, 80), template: str(a.template, 40) })).filter((a) => a.name),
      schedules: list(b.schedules, MAX_PACK_SCHEDULES).map((s) => ({ title: str(s.title, 120).trim(), prompt: str(s.prompt, 20_000).trim(), timing: s.timing && typeof s.timing === 'object' ? s.timing : null })).filter((s) => s.title && s.prompt && s.timing),
      notes: list(b.notes, MAX_PACK_NOTES).map((n) => ({ text: str(n.text, 1000).trim(), kind: str(n.kind, 20), ...(n.until ? { until: str(n.until, 10) } : {}), ...(n.pinned === true ? { pinned: true } : {}) })).filter((n) => n.text),
    };
  });
  if (bots.length === 0) throw new Error('there are no bots in this file');
  return { teams, bots };
}

/** The handles the bots get here: their own where free, else numbered. `slug(name)` makes one for a bot without. */
export function handlesFor(bots, taken, slug) {
  const used = new Set(taken);
  return bots.map((b) => {
    let h = b.handle || slug(b.name);
    const base = h.slice(0, 28).replace(/-+$/, '');
    for (let n = 2; used.has(h); n += 1) h = `${base}-${n}`;
    used.add(h);
    return h;
  });
}

/** `text` with the mentions of bots that got another handle (`renamed`: old → new) following them. */
export const renameMentions = (text, renamed) =>
  renamed.size === 0 ? text : String(text).replace(/(^|[^A-Za-z0-9_@.+/\\-])@([a-z0-9][a-z0-9-]*)/g, (all, pre, handle) => (renamed.has(handle) ? `${pre}@${renamed.get(handle)}` : all));
