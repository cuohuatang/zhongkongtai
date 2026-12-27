/**
 * Pictures and files of chat messages: what the connectors of Telegram, Discord, Slack and Feishu share.
 * No connector itself, and nothing here knows a token: `download` puts neither the address nor a header
 * in an error.
 *
 * @module @kadaliao/dsh-bots/lib/channels/media
 */

/** Images, and files, of one message a connector reads (the panel's limit for a message). */
export const MAX_MEDIA = 10;
/** An image is read within this long, at most this big; a file likewise. */
export const IMAGE_TIMEOUT_MS = 20_000;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const FILE_TIMEOUT_MS = 60_000;
export const MAX_READ_FILE_BYTES = 50 * 1024 * 1024;
export const UPLOAD_TIMEOUT_MS = 120_000;

const mb = (bytes) => Math.round(bytes / 1024 / 1024);
/** The types of picture a bot can be shown; any other (HEIC, SVG) is a file. */
const PICTURE = /^image\/(?:png|jpe?g|webp|gif)$/i;

/** A file's name for show and to save it under: no control characters, no folder. */
export const fileName = (v, fallback = 'file') => String(v ?? '').replace(/[\0-\x1f/\\]+/g, ' ').trim().slice(0, 200) || fallback;

/** The media type of image bytes the attachment store takes, by their first bytes, or ''. */
export function imageType(b) {
  const starts = (...xs) => xs.every((x, i) => b[i] === x);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0x52, 0x49, 0x46, 0x46) && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return '';
}

/** A response body of at most `max` bytes; a bigger one is not read to the end. */
export async function bodyBytes(res, max, what = 'image') {
  const tooBig = () => Object.assign(new Error(`the ${what} is larger than ${mb(max)} MB`), { answered: true, tooBig: true });
  if (Number(res.headers?.get?.('content-length')) > max) throw tooBig();
  const reader = res.body?.getReader?.();
  if (!reader) {
    const all = new Uint8Array(await res.arrayBuffer());
    if (all.length > max) throw tooBig();
    return all;
  }
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** GET `url`: `{data, type}`, at most `max` bytes. */
export async function download(fetchImpl, url, { headers = {}, max, timeoutMs, signal, what = 'file' }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (res.status !== 200) throw Object.assign(new Error(`HTTP ${res.status}`), { answered: true, status: res.status });
    return { data: await bodyBytes(res, max, what), type: String(res.headers?.get?.('content-type') ?? '') };
  } catch (error) {
    if (error?.answered) throw error;
    // The runtime's own words may name the address, which can carry a token or a signature.
    throw new Error(timeout.aborted ? 'timed out' : String(error?.cause?.code ?? 'network error'));
  }
}

/**
 * What a message carries, as the bot reads it and the connector fetches it. `list`: `{key, name?, type,
 * size?, why?}[]` (`key`: what the connector needs to fetch it; `why`: it cannot be read, for this
 * reason). Returns `{images, files, marks}`: `marks` stand in the message's words (`[image]`,
 * `[file: plan.pdf]`), with the reason for one that is not read, so the bot can tell the person.
 */
export function sortMedia(list, { maxImage = MAX_IMAGE_BYTES, maxFile = MAX_READ_FILE_BYTES } = {}) {
  const images = [];
  const files = [];
  const marks = [];
  for (const x of list ?? []) {
    const picture = PICTURE.test(x.type ?? '');
    const into = picture ? images : files;
    const max = picture ? maxImage : maxFile;
    const name = x.name ? fileName(x.name) : '';
    const why = x.why || (Number(x.size) > max ? `not read: ${mb(x.size)} MB, more than the ${mb(max)} MB that can be read from here` : into.length >= MAX_MEDIA ? `not read: more than ${MAX_MEDIA} in one message` : '');
    marks.push(`[${picture ? 'image' : `file: ${name || 'file'}`}${why ? ` (${why})` : ''}]`);
    if (!why) into.push({ key: x.key, ...(name ? { name } : {}), ...(x.size ? { size: Number(x.size) } : {}), ...(x.type ? { type: x.type } : {}) });
  }
  return { images, files, marks };
}

/** A message's words with the marks of what it carries on a line of their own. */
export const withMarks = (text, marks) => [text, marks.join(' ')].filter(Boolean).join('\n');

/**
 * The fields of a channel message for its own media and that of the message it replies to (`quoted`:
 * `{who, text, media}`), which reads as its context. The message's own come first.
 */
export function mediaFields(own, quoted = null) {
  const from = (x) => ({ ...x, from: 'the quoted message', who: quoted.who });
  const images = [...own.images, ...(quoted?.media.images.map(from) ?? [])].slice(0, MAX_MEDIA);
  const files = [...own.files, ...(quoted?.media.files.map(from) ?? [])].slice(0, MAX_MEDIA);
  return {
    ...(images.length ? { images } : {}),
    ...(files.length ? { files } : {}),
    ...(quoted?.media.marks.length ? { context: [{ kind: 'quoted', who: quoted.who, text: withMarks(String(quoted.text ?? '').trim().slice(0, 2000), quoted.media.marks) }] } : {}),
  };
}

/**
 * `readImages` and `readFiles` of a connector: `get(entry, {max, timeoutMs, what})` fetches the bytes of
 * one entry. All at once; one that cannot be read is logged and left out. Neither ever throws.
 */
export function mediaReaders({ kind, get, log, maxImage = MAX_IMAGE_BYTES, maxFile = MAX_READ_FILE_BYTES }) {
  const each = async (list, what, read) => {
    const got = await Promise.all(
      (Array.isArray(list) ? list : []).slice(0, MAX_MEDIA).map(async (x) => {
        try {
          return await read(x);
        } catch (e) {
          log(`${kind}: ${what === 'image' ? 'an image' : 'a file'} of a message was not read (${x?.name ? `${x.name}: ` : ''}${e?.message ?? e})`);
          return null;
        }
      }),
    );
    return got.filter(Boolean);
  };
  return {
    readImages: (msg) =>
      each(msg?.images, 'image', async (x) => {
        const data = await get(x, { max: maxImage, timeoutMs: IMAGE_TIMEOUT_MS, what: 'image' });
        const mediaType = imageType(data);
        if (!mediaType) throw new Error('it is not a PNG, JPEG, WebP or GIF');
        const name = x.from ? `in ${x.from}${x.who ? `, from ${String(x.who).replace(/[\\/]+/g, ' ').trim()}` : ''}`.slice(0, 120) : x.name;
        return { mediaType, data, ...(name ? { name } : {}) };
      }),
    readFiles: (msg) => each(msg?.files, 'file', async (x) => ({ name: fileName(x.name), data: await get(x, { max: maxFile, timeoutMs: FILE_TIMEOUT_MS, what: 'file' }) })),
  };
}

/** What `sendFile` was given, checked: `{name, data, mediaType}`; throws `empty` or `tooBig` with `limit`. */
export function outgoing(file, limit) {
  const data = file?.data instanceof Uint8Array ? file.data : null;
  const name = fileName(file?.name);
  if (!data?.length) throw Object.assign(new Error(`${name} is empty`), { empty: true });
  if (data.length > limit) throw Object.assign(new Error(`${name} is larger than ${mb(limit)} MB`), { tooBig: true, limit });
  return { name, data, mediaType: imageType(data) };
}
