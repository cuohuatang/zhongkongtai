/**
 * Words in the chats: which messages hold them, and a line of each to show. Pure functions over the
 * messages of the timeline (`lib/store.mjs`).
 *
 * @module @kadaliao/dsh-bots/lib/chat-search
 */

/** The longest line shown of a message. */
export const SNIPPET_MAX = 120;
/** How much of a line comes before the first word found in it: little, so the word is in view in a narrow list. */
const LEAD = 14;

/** The words of a query, in lower case, each once: a message has to hold all of them. */
export const termsOf = (q) => [...new Set(String(q ?? '').toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8);

/** A message as the search reads it: its words on one line without Markdown's marks, then the names of its files. */
export function searchable(m) {
  const text = String(m?.text ?? '')
    .replace(/```[\w-]*|\*\*|__|~~|`/g, '')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  const files = [...(Array.isArray(m?.files) ? m.files : []), ...(Array.isArray(m?.delivered) ? m.delivered : [])].map((f) => String(f?.name ?? '')).filter(Boolean);
  return [text, ...files].filter(Boolean).join(' · ');
}

/** The part of `line` around the first of `terms` in it, `…` where it was cut. */
export function snippet(line, terms, max = SNIPPET_MAX) {
  if (line.length <= max) return line;
  const low = line.toLowerCase();
  const first = Math.min(...terms.map((w) => low.indexOf(w)).filter((i) => i >= 0), line.length);
  let from = first >= line.length ? 0 : Math.max(0, first - LEAD);
  let to = Math.min(line.length, from + max);
  // Never through the middle of a character (an emoji is two code units).
  const splits = (i) => i > 0 && i < line.length && /[\udc00-\udfff]/.test(line[i]) && /[\ud800-\udbff]/.test(line[i - 1]);
  if (splits(from)) from += 1;
  if (splits(to)) to -= 1;
  return `${from > 0 ? '…' : ''}${line.slice(from, to).trim()}${to < line.length ? '…' : ''}`;
}

/**
 * The messages among `list` (oldest first) that hold every word of `q`, newest first: `{total, items}`,
 * at most `limit` items of `{m, snippet}`. An empty query finds nothing.
 */
export function searchMessages(list, q, { limit = 30 } = {}) {
  const terms = termsOf(q);
  const items = [];
  let total = 0;
  if (!terms.length) return { total, items };
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const line = searchable(list[i]);
    const low = line.toLowerCase();
    if (!terms.every((w) => low.includes(w))) continue;
    total += 1;
    if (items.length < limit) items.push({ m: list[i], snippet: snippet(line, terms) });
  }
  return { total, items };
}
