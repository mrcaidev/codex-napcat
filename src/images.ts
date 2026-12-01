import type { Message, Segment } from './messages.ts';

type Request = (action: string, params: object) => Promise<unknown>;

function decode(data: string, remaining: number) {
  if (data.length > 4 * Math.ceil(remaining / 3)) throw new Error('image too large');
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > remaining) throw new Error('invalid image size');
  return bytes;
}

function qqImageUrl(url: URL) {
  const knownHost = url.hostname === 'multimedia.nt.qq.com.cn' || /\.(qq\.com|qpic\.cn|gtimg\.cn)$/i.test(url.hostname);
  return knownHost && ['http:', 'https:'].includes(url.protocol) && !url.port && !url.username && !url.password;
}

async function readSource(value: unknown, remaining: number, timeout: number) {
  if (typeof value !== 'string') return;
  const inline = /^(?:base64:\/\/|data:image\/[\w.+-]+;base64,)/i.exec(value);
  if (inline) return decode(value.slice(inline[0].length), remaining);
  if (!URL.canParse(value)) return;
  let url = new URL(value);
  const signal = AbortSignal.timeout(timeout);
  for (let redirects = 0; redirects <= 3 && qqImageUrl(url); redirects++) {
    const response = await fetch(url, { signal, redirect: 'manual' });
    const location = response.headers.get('location');
    if (location && [301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    if (!response.ok || !response.body || /^(?:text\/|application\/json)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel();
      return;
    }
    return readBody(response.body, remaining);
  }
}

export async function readBody(body: NonNullable<Response['body']>, remaining: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > remaining) throw new Error('image too large');
    chunks.push(chunk);
  }
  if (!size) throw new Error('empty image');
  return Buffer.concat(chunks, size);
}

async function firstImageSource(sources: unknown[], remaining: number, timeout: number) {
  for (const source of new Set(sources)) {
    try {
      const bytes = await readSource(source, remaining, timeout);
      if (bytes) return bytes;
    } catch { /* Try the next representation when a link has expired. */ }
  }
}

async function readImage({ data }: Segment, request: Request, remaining: number, timeout: number) {
  const direct = await firstImageSource([data.url, data.file], remaining, timeout);
  if (direct) return direct;
  for (const id of new Set([data.file_id, data.file])) {
    if (typeof id !== 'string') continue;
    const file = id.replace(/^file:\/\/(?=\d+$)/, '');
    if (!file || /^(?:[a-z]+:|[/.\\])/i.test(file) || file.includes('..')) continue;
    try {
      const info = await request('get_image', { file, file_id: file }) as
        { base64?: string; url?: string; file?: string } | null;
      const base64 = info?.base64;
      const inline = base64 && !/^(?:data:|base64:\/\/)/i.test(base64) ? 'base64://' + base64 : base64;
      const bytes = await firstImageSource([inline, info?.url, info?.file], remaining, timeout);
      if (bytes) return bytes;
    } catch { /* Some NapCat versions resolve only one of the two identifiers. */ }
  }
}

export async function collectImages(messages: Message[], request: Request, timeout: number) {
  const images: Buffer[] = [];
  const attachments: Array<{ message: string; part: number; image: number | null }> = [];
  let remaining = 32 * 1024 * 1024;
  for (const message of messages) {
    for (const [index, part] of message.segments.entries()) {
      if (part.type !== 'image') continue;
      let bytes: Buffer | undefined;
      try {
        if (remaining > 0) bytes = await readImage(part, request, remaining, timeout);
      } catch { /* Keep the rest of a mixed message usable when an image expires. */ }
      if (bytes) {
        images.push(bytes);
        remaining -= bytes.length;
      }
      attachments.push({ message: message.id, part: index + 1, image: bytes ? images.length : null });
    }
  }
  return { images, attachments };
}
