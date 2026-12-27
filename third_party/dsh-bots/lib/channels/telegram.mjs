/**
 * Telegram transport for chat channels, over the Bot API with `fetch` only:
 * `getMe`, long-polling `getUpdates`, `sendMessage` and `sendChatAction`.
 *
 * Transport only: it knows nothing about bots, pairing or the store
 * (lib/channels.mjs decides what a message means). It never puts the token in
 * a log line, an error or a status; the token is part of every request URL,
 * so every text that could carry it is redacted.
 *
 * `apiBase` defaults to `BOTS_TELEGRAM_API` or https://api.telegram.org, so a
 * local stand-in of the Bot API can be used for testing.
 *
 * Threads: `threadId` on a message is its forum topic (`message_thread_id`),
 * reported only for topic messages (`is_topic_message`: a topic of a forum
 * supergroup, or of a private chat with topics turned on). The General topic,
 * plain groups and private chats have none, and a reply chain is not a thread
 * in Telegram. `send(…, {threadId})` and `typing(…, {threadId})` post into
 * that topic (`message_thread_id`); with `replyTo` as well, the first part
 * quotes that message inside the topic. A topic that is gone gets the reply
 * in the chat instead.
 *
 * Pictures and files: a photo reads as `[image]` and a document, video, audio
 * or voice message as `[file: name]`, after the caption; `readImages` and
 * `readFiles` fetch them (`getFile`, then the file endpoint; Telegram gives bots
 * files of at most 20 MB) when the hub asks. Those of the message it replies to
 * come along, as its context. The messages of an album arrive one by one and
 * are reported as one. `sendFile` sends a PNG, JPEG or WebP of at most 10 MB as
 * a photo, anything else (or a photo Telegram refuses) as a document, at most
 * 50 MB.
 *
 * @module @kadaliao/dsh-bots/lib/channels/telegram
 */

import { redact, splitText } from '../channels.mjs';
import { MAX_IMAGE_BYTES, UPLOAD_TIMEOUT_MS, download, mediaFields, mediaReaders, outgoing, sortMedia, withMarks } from './media.mjs';

export const kind = 'telegram';
export const TEXT_LIMIT = 4096;
/** The biggest file a bot may send. */
export const FILE_LIMIT = 50 * 1024 * 1024;
/** The biggest file Telegram gives a bot (`getFile`). */
const MAX_READ_BYTES = 20 * 1024 * 1024;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** The messages of an album come together; one is complete when none followed for this long. */
const ALBUM_WAIT_MS = 1000;

const DEFAULT_API = 'https://api.telegram.org';
/** Seconds one getUpdates call waits for news. */
const POLL_TIMEOUT_S = 40;
const CONFLICT_RETRY_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;

const TOKEN_REJECTED = 'Telegram rejected the bot token (401 Unauthorized). Copy it again from @BotFather.';
const CONFLICT = 'Another program is using this bot token (Telegram answered 409 Conflict). Stop it, or create a separate bot with @BotFather for the team.';

/** What Telegram says when a message goes to a topic that no longer exists. */
const THREAD_GONE = /thread not found/i;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A topic id for `message_thread_id`, or null. */
const topicOf = (id) => (id != null && /^\d{1,15}$/.test(String(id)) && Number(id) > 0 ? Number(id) : null);

/**
 * @param {{
 *   token: string,
 *   onMessage: (msg: object) => void,
 *   onStatus?: (s: {state: 'connecting'|'connected'|'error'|'stopped', detail?: string, fatal?: boolean}) => void,
 *   fetchImpl?: typeof fetch,
 *   apiBase?: string,
 *   log?: (line: string) => void,
 *   pollTimeout?: number,                                  // seconds, for tests
 *   albumWait?: number,                                    // ms, for tests
 *   sleep?: (ms: number, signal: AbortSignal) => Promise<void>,  // for tests
 * }} opts
 */
export function createConnector(opts) {
  const secret = String(opts?.token ?? '').trim();
  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
  const base = String(opts?.apiBase || process.env.BOTS_TELEGRAM_API || DEFAULT_API).replace(/\/+$/, '');
  const pollTimeout = Number.isFinite(opts?.pollTimeout) ? opts.pollTimeout : POLL_TIMEOUT_S;
  const onMessage = typeof opts?.onMessage === 'function' ? opts.onMessage : () => {};
  const clean = (s) => redact(String(s ?? ''), [secret]);
  const log = (line) => {
    try {
      opts?.log?.(clean(line));
    } catch {
      // Logging is a convenience.
    }
  };
  const halt = new AbortController();
  const sleep =
    opts?.sleep ??
    ((ms, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve();
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        }
        signal.addEventListener('abort', done, { once: true });
      }));
  const wait = (ms) => sleep(ms, halt.signal);

  let stopped = false;
  let stopping = null;
  let me = null;
  let offset = 0;
  let loop = null;
  let state = 'stopped';
  const status = (s) => {
    state = s.state;
    try {
      opts?.onStatus?.({ state: s.state, ...(s.detail ? { detail: clean(s.detail) } : {}), ...(s.fatal ? { fatal: true } : {}) });
    } catch {
      // The listener's problem.
    }
  };

  /** One Bot API call; `body` is JSON, or a FormData (an upload). Errors carry `code` (error_code or HTTP status) and `retryAfter`. */
  async function call(method, body, timeoutMs = 30_000, { afterStop = false } = {}) {
    const signal = afterStop ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([halt.signal, AbortSignal.timeout(timeoutMs)]);
    let res;
    let json = null;
    try {
      res = await fetchImpl(`${base}/bot${secret}/${method}`, {
        method: 'POST',
        ...(body instanceof FormData ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
        signal,
      });
      try {
        json = await res.json();
      } catch {
        json = null;
      }
    } catch (error) {
      const why = error?.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError' ? 'timed out' : error?.cause?.code ?? error?.cause?.message ?? error?.message ?? 'network error';
      const e = new Error(clean(`could not reach Telegram (${method}: ${why})`));
      e.network = true;
      throw e;
    }
    if (json && json.ok === true) return json.result;
    const description = clean(json?.description ?? `HTTP ${res.status}`);
    const e = new Error(`Telegram ${method}: ${description}`);
    e.code = Number(json?.error_code ?? res.status) || 0;
    e.description = description;
    if (json?.parameters?.retry_after !== undefined) e.retryAfter = Number(json.parameters.retry_after) || 1;
    throw e;
  }

  /** A call that waits out 429 Too Many Requests a few times. */
  async function polite(method, body, timeoutMs) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await call(method, body, timeoutMs);
      } catch (error) {
        if (error.code !== 429 || attempt >= 4 || stopped) throw error;
        await wait(Math.min(60, error.retryAfter ?? 1) * 1000);
      }
    }
  }

  const chatIdOf = (id) => (/^-?\d+$/.test(String(id)) ? Number(id) : String(id));

  /** What a message carries: its photo (the biggest size a bot can get), or its one file. */
  function mediaOf(m) {
    const list = [];
    const sizes = (Array.isArray(m?.photo) ? m.photo : []).filter((p) => p?.file_id);
    const photo = sizes.findLast((p) => !(Number(p.file_size) > MAX_READ_BYTES)) ?? sizes.at(-1);
    if (photo) list.push({ key: photo.file_id, type: 'image/jpeg', size: photo.file_size });
    // A GIF comes as `animation` and as `document`, the same file.
    const kinds = [['document', 'file'], ['animation', 'animation.mp4'], ['video', 'video.mp4'], ['audio', 'audio.mp3'], ['voice', 'voice.ogg'], ['video_note', 'video.mp4']];
    const [k, fallback] = kinds.find(([x]) => m?.[x]?.file_id) ?? [];
    if (k) list.push({ key: m[k].file_id, name: m[k].file_name || fallback, type: m[k].mime_type || '', size: m[k].file_size });
    return sortMedia(list, { maxImage: Math.min(MAX_IMAGE_BYTES, MAX_READ_BYTES), maxFile: MAX_READ_BYTES });
  }
  const nameOf = (from) => [from?.first_name, from?.last_name].filter(Boolean).join(' ').trim() || (from?.username ? `@${from.username}` : String(from?.id ?? ''));

  /** A Bot API message as a channel message, or null when it is not for us. */
  function toMessage(m) {
    if (!m || typeof m !== 'object') return null;
    const text = typeof m.text === 'string' ? m.text : typeof m.caption === 'string' ? m.caption : '';
    const media = mediaOf(m);
    if (text.trim() === '' && !media.marks.length) return null;
    const from = m.from;
    if (!from || from.is_bot || String(from.id) === String(me?.id)) return null;
    const chat = m.chat ?? {};
    const isDirect = chat.type === 'private';
    const username = String(me?.username ?? '');
    const at = `@${username.toLowerCase()}`;
    let mentioned = isDirect;
    const entities = typeof m.text === 'string' ? m.entities : m.caption_entities;
    for (const e of Array.isArray(entities) ? entities : []) {
      const part = text.slice(e.offset, e.offset + e.length).toLowerCase();
      if (username && e.type === 'mention' && part === at) mentioned = true;
      if (username && e.type === 'bot_command' && part.endsWith(at)) mentioned = true;
      if (e.type === 'text_mention' && String(e.user?.id) === String(me?.id)) mentioned = true;
    }
    if (me && String(m.reply_to_message?.from?.id ?? '') === String(me.id)) mentioned = true;
    const stripped = username ? text.replace(new RegExp(`@${escapeRe(username)}\\b`, 'gi'), '') : text;
    const body = stripped
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/ +([,，.。!?！？:：])/g, '$1')
      .replace(/^[ \t,，:：]+/, '')
      .trim();
    // Outside a topic, message_thread_id names a reply chain: not a thread here.
    const topic = m.is_topic_message === true && Number.isInteger(m.message_thread_id) ? String(m.message_thread_id) : '';
    return {
      chatId: String(chat.id),
      messageId: String(m.message_id),
      userId: String(from.id),
      userName: nameOf(from),
      text: withMarks(body, media.marks),
      isDirect,
      mentioned,
      ...(isDirect ? {} : { chatTitle: String(chat.title ?? '') }),
      ...(topic ? { threadId: topic } : {}),
      ...(m.reply_to_message?.message_id != null ? { repliedTo: String(m.reply_to_message.message_id) } : {}),
      ...mediaFields(media, quotedOf(m.reply_to_message)),
    };
  }
  const quotedOf = (q) => (q ? { who: nameOf(q.from ?? q.sender_chat), text: q.text ?? q.caption, media: mediaOf(q) } : null);

  function emit(msg) {
    try {
      onMessage(msg);
    } catch (error) {
      log(`telegram: a message handler failed: ${error?.message ?? error}`);
    }
  }
  /** chat → the album being collected there: `{id, msg, timer}`. */
  const albums = new Map();
  function flushAlbum(chatId) {
    const album = albums.get(chatId);
    if (!album) return;
    albums.delete(chatId);
    clearTimeout(album.timer);
    emit(album.msg);
  }
  /** Report a message; those of one album (`media_group_id`) as one, and nothing said after it before it. */
  function report(msg, albumId) {
    const album = albums.get(msg.chatId);
    if (album && album.id !== albumId) flushAlbum(msg.chatId);
    if (!albumId) return emit(msg);
    const cur = albums.get(msg.chatId);
    if (cur) {
      clearTimeout(cur.timer);
      const { msg: m } = cur;
      m.text = `${m.text}\n${msg.text}`;
      m.mentioned ||= msg.mentioned;
      for (const k of ['images', 'files']) if (msg[k]) m[k] = [...(m[k] ?? []), ...msg[k]].filter((x, i, all) => all.findIndex((y) => y.key === x.key) === i).slice(0, 10);
    } else albums.set(msg.chatId, { id: albumId, msg });
    const next = albums.get(msg.chatId);
    next.timer = setTimeout(() => flushAlbum(msg.chatId), opts?.albumWait ?? ALBUM_WAIT_MS);
  }

  /** The bytes of a file by its id. */
  async function getBytes(x, o) {
    if (stopped) throw new Error('the connector was stopped');
    const f = await polite('getFile', { file_id: String(x.key) }, 20_000);
    const path = String(f?.file_path ?? '');
    if (!path) throw new Error('Telegram gave no file');
    return (await download(fetchImpl, `${base}/file/bot${secret}/${path.split('/').map(encodeURIComponent).join('/')}`, { ...o, signal: halt.signal })).data;
  }
  const readers = mediaReaders({ kind: 'telegram', get: getBytes, log, maxImage: MAX_READ_BYTES, maxFile: MAX_READ_BYTES });

  async function poll() {
    let failures = 0;
    let webhookCleared = false;
    while (!stopped) {
      let updates;
      try {
        updates = await call('getUpdates', { offset, timeout: pollTimeout, allowed_updates: ['message'] }, (pollTimeout + 15) * 1000);
      } catch (error) {
        if (stopped) break;
        if (error.code === 401 || error.code === 404) {
          status({ state: 'error', detail: TOKEN_REJECTED, fatal: true });
          log(`telegram: ${error.message}; stopped polling`);
          break;
        }
        if (error.code === 409) {
          // A webhook set elsewhere blocks polling; this token now belongs to the team.
          if (/webhook/i.test(error.description ?? '') && !webhookCleared) {
            webhookCleared = true;
            try {
              await call('deleteWebhook', { drop_pending_updates: false });
              log('telegram: removed the webhook set for this bot so it can poll');
              continue;
            } catch (e) {
              log(`telegram: deleteWebhook: ${e.message}`);
            }
          }
          status({ state: 'error', detail: CONFLICT });
          await wait(CONFLICT_RETRY_MS);
          continue;
        }
        if (error.code === 429) {
          await wait(Math.min(60, error.retryAfter ?? 5) * 1000);
          continue;
        }
        failures += 1;
        const ms = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(failures - 1, 6));
        // One dropped poll is a blip (reconnecting); more in a row is an outage worth showing.
        status({ state: failures === 1 ? 'connecting' : 'error', detail: `${error.message}; retrying in ${Math.round(ms / 1000)} s` });
        log(`telegram: ${error.message}`);
        await wait(ms);
        continue;
      }
      if (stopped) break;
      if (failures > 0 || state !== 'connected') status({ state: 'connected' });
      failures = 0;
      for (const update of Array.isArray(updates) ? updates : []) {
        if (Number.isInteger(update?.update_id)) offset = Math.max(offset, update.update_id + 1);
        const msg = toMessage(update?.message);
        if (msg) report(msg, update.message.media_group_id ? String(update.message.media_group_id) : '');
      }
    }
  }

  return {
    /** Check the token with getMe, then poll in the background. */
    async start() {
      if (stopped) throw new Error('the connector was stopped');
      if (!secret) {
        status({ state: 'error', detail: 'no bot token', fatal: true });
        throw Object.assign(new Error('no bot token'), { fatal: true });
      }
      status({ state: 'connecting' });
      for (let attempt = 0; ; attempt += 1) {
        try {
          me = await call('getMe', {}, 20_000);
          break;
        } catch (error) {
          if (stopped) throw new Error('the connector was stopped');
          if (error.code === 401 || error.code === 404) {
            status({ state: 'error', detail: TOKEN_REJECTED, fatal: true });
            throw Object.assign(new Error(TOKEN_REJECTED), { fatal: true });
          }
          const ms = error.code === 429 ? Math.min(60, error.retryAfter ?? 5) * 1000 : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt, 6));
          status({ state: 'error', detail: `${error.message}; retrying in ${Math.round(ms / 1000)} s` });
          await wait(ms);
          if (stopped) throw new Error('the connector was stopped');
        }
      }
      status({ state: 'connected' });
      loop = poll().catch((error) => {
        if (!stopped) {
          status({ state: 'error', detail: error?.message ?? String(error) });
          log(`telegram: polling ended: ${error?.message ?? error}`);
        }
      });
      return { id: String(me?.id ?? ''), username: String(me?.username ?? ''), name: String(me?.first_name ?? me?.username ?? '') };
    },

    /**
     * Stop polling; idempotent, nothing reconnects afterwards. Telegram forgets
     * updates only when a later getUpdates confirms them, so the last batch is
     * confirmed on the way out (best effort): a restart does not get it again.
     */
    stop() {
      if (stopping) return stopping;
      // Its updates are confirmed below: an album not reported yet would be lost.
      for (const chatId of [...albums.keys()]) flushAlbum(chatId);
      stopped = true;
      halt.abort();
      stopping = Promise.resolve(loop)
        .catch(() => {})
        .then(() => (offset > 0 ? call('getUpdates', { offset, timeout: 0, limit: 1 }, 3000, { afterStop: true }).catch(() => {}) : undefined))
        .then(() => status({ state: 'stopped' }));
      return stopping;
    },

    /**
     * Send plain text, in parts of at most TEXT_LIMIT; the first part answers
     * `replyTo`. With `threadId` (a forum topic) every part goes to that topic.
     */
    async send(chatId, text, sendOpts = {}) {
      let first = true;
      let topic = topicOf(sendOpts?.threadId);
      const ids = [];
      const keep = (r) => {
        if (r?.message_id != null) ids.push(String(r.message_id));
      };
      for (const part of splitText(text, TEXT_LIMIT)) {
        const replyTo = first && sendOpts?.replyTo && /^\d+$/.test(String(sendOpts.replyTo)) ? Number(sendOpts.replyTo) : null;
        const body = {
          chat_id: chatIdOf(chatId),
          text: part,
          ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
        };
        try {
          keep(await polite('sendMessage', topic ? { ...body, message_thread_id: topic } : body));
        } catch (error) {
          // The topic was deleted: the reply still reaches the chat.
          if (!topic || error.code !== 400 || !THREAD_GONE.test(error.description ?? '')) throw error;
          log(`telegram: topic ${topic} is gone; sending to the chat`);
          topic = null;
          keep(await polite('sendMessage', body));
        }
        first = false;
      }
      return { ids };
    },

    /**
     * Send one file as a message of its own: a PNG, JPEG or WebP of at most 10 MB as a photo, anything
     * else, or a photo Telegram will not take (its size in pixels, say), as a document. `replyTo` and
     * `threadId` as in `send`.
     */
    async sendFile(chatId, file, sendOpts = {}) {
      const { name, data, mediaType } = outgoing(file, FILE_LIMIT);
      let topic = topicOf(sendOpts?.threadId);
      const replyTo = /^\d+$/.test(String(sendOpts?.replyTo ?? '')) ? Number(sendOpts.replyTo) : null;
      const as = async (method, field) => {
        const form = new FormData();
        form.set('chat_id', String(chatId));
        if (topic) form.set('message_thread_id', String(topic));
        if (replyTo) form.set('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
        form.set(field, new Blob([data], { type: mediaType || 'application/octet-stream' }), name);
        try {
          return await polite(method, form, UPLOAD_TIMEOUT_MS);
        } catch (error) {
          if (error.code === 413) throw Object.assign(error, { tooBig: true });
          if (!topic || error.code !== 400 || !THREAD_GONE.test(error.description ?? '')) throw error;
          log(`telegram: topic ${topic} is gone; sending to the chat`);
          topic = null;
          return as(method, field);
        }
      };
      let sent = null;
      if (mediaType && mediaType !== 'image/gif' && data.length <= MAX_PHOTO_BYTES) {
        try {
          sent = await as('sendPhoto', 'photo');
        } catch (error) {
          if (error.code !== 400) throw error;
          log(`telegram: ${name} did not go as a photo (${error.message}); sending it as a file`);
        }
      }
      sent ??= await as('sendDocument', 'document');
      return { ids: sent?.message_id != null ? [String(sent.message_id)] : [] };
    },

    /** The images, and files, of a message it reported; the hub asks once the message is for the team. */
    ...readers,

    /** "typing…" in the chat (or its topic `threadId`) for about five seconds. */
    async typing(chatId, typingOpts = {}) {
      const topic = topicOf(typingOpts?.threadId);
      await call('sendChatAction', { chat_id: chatIdOf(chatId), ...(topic ? { message_thread_id: topic } : {}), action: 'typing' }, 10_000);
    },
  };
}
