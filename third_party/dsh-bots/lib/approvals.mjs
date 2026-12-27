/**
 * "Always allow this": what the person allowed a bot for good, and whether a call that waits for
 * approval is that very thing again. A rule holds one exact call, never a pattern: the same tool, in
 * the same folder, asking for the same access, with the same command (or arguments) to the letter.
 * A shell takes `a && b`, so a rule by prefix would allow anything after it.
 *
 * @module @kadaliao/dsh-bots/lib/approvals
 */

import { resolve } from 'node:path';
import { argsOf, scrub, toolKind } from './activity.mjs';

/** The most rules one bot keeps. */
export const MAX_RULES = 100;
/** The longest command (or arguments, as JSON) a rule holds; the person reads it before allowing it. */
export const MAX_WHAT = 2000;

/** Arguments of a shell call that say nothing about what it does. */
const SHELL_ASIDE = new Set(['command', 'workdir', 'sandbox_permissions', 'justification', 'description', 'timeoutMs', 'run_in_background']);
const text = (v) => (typeof v === 'string' ? v : '');

/** JSON with the keys of every object in order, so that equal arguments read equal. */
const canonical = (v) =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(',')}]`
    : v && typeof v === 'object'
      ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
      : (JSON.stringify(v) ?? 'null');

/**
 * What a waiting call does, for its card: `{text, folder}` of a shell command, secrets taken out, or null.
 * @param {{tool: string, args: object|string, folder: string, secrets?: string[]}} call
 */
export function callShown({ tool, args: raw, folder, secrets = [] }) {
  const command = toolKind(tool) === 'shell' ? text(argsOf(raw).command) : '';
  if (!command.trim()) return null;
  const said = scrub(command, secrets);
  return { text: said.length > MAX_WHAT ? `${said.slice(0, MAX_WHAT)}…` : said, ...(folder ? { folder: resolve(folder, text(argsOf(raw).workdir)) } : {}) };
}

/**
 * The rule that would allow this call for good, or null when it cannot be one: a file being written or
 * edited (its content differs every time), a shell command that does not ask for wider access by itself
 * (a persistent shell, whose folder and variables are not known), arguments this module does not know,
 * anything that holds a secret or is too long to read, or no folder.
 * @param {{tool: string, args: object|string, reason?: string, folder: string, secrets?: string[]}} call
 * @returns {{tool: string, folder: string, access: string, what: string, why: string} | null}
 */
export function ruleFor({ tool, args: raw, reason = '', folder, secrets = [] }) {
  const kind = toolKind(tool);
  if (!tool || !folder || kind === 'write' || kind === 'edit') return null;
  const args = argsOf(raw);
  // Arguments that could not be read are not "no arguments".
  if (typeof raw === 'string' && raw.trim() && raw.trim() !== '{}' && !Object.keys(args).length) return null;
  const access = text(args.sandbox_permissions);
  let what;
  if (kind === 'shell') {
    if (!text(args.command).trim() || !access || Object.keys(args).some((k) => !SHELL_ASIDE.has(k))) return null;
    what = args.command;
  } else {
    const { justification: _, sandbox_permissions: __, ...rest } = args;
    what = canonical(rest);
  }
  if (what.length > MAX_WHAT || scrub(what, secrets) !== what) return null;
  // Harness writes the bot's words for this one time at the end of the reason; what comes before them
  // (the access, another computer) counts.
  const said = text(args.justification).trim();
  const why = said && reason.trim().endsWith(said) ? reason.trim().slice(0, -said.length) : reason.trim();
  if (why.length > MAX_WHAT) return null;
  return { tool, folder: resolve(folder, kind === 'shell' ? text(args.workdir) : ''), access, what, why };
}

/** Whether two rules allow the same call. */
export const sameRule = (a, b) => Boolean(a && b) && ['tool', 'folder', 'access', 'what', 'why'].every((k) => a[k] === b[k]);

/** A bot's rules as stored: anything that is not a whole rule is dropped. */
export function normalizeRules(list) {
  const out = [];
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || typeof r !== 'object' || !text(r.id) || !text(r.tool) || !text(r.folder) || !text(r.what)) continue;
    if (typeof r.access !== 'string' || typeof r.why !== 'string') continue;
    if (out.some((x) => x.id === r.id || sameRule(x, r))) continue;
    out.push({ id: r.id, at: Number(r.at) || 0, tool: r.tool, folder: r.folder, access: r.access, what: r.what, why: r.why });
  }
  return out.slice(0, MAX_RULES);
}
