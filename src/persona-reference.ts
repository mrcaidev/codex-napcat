import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBody } from './images.ts';

export type PersonaReference = { url: string; directory: string };

export function bindPersonaReference(persona: string, state: string): PersonaReference | undefined {
  const url = /\[三视参考图\]\((https:\/\/[^\s)]+)\)/u.exec(readFileSync(persona, 'utf8'))?.[1];
  if (!url) return;
  const key = createHash('sha256').update(url).digest('hex');
  const directory = join(state, 'persona-reference', key);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return { url, directory };
}

export async function loadPersonaReference({ url, directory }: PersonaReference) {
  const path = join(directory, 'portrait.png');
  let bytes: Buffer;
  try { bytes = readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
    if (!response.ok || !response.body) throw new Error('reference download failed');
    bytes = await readBody(response.body, 32 * 1024 * 1024);
    if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('invalid PNG');
    const temp = join(directory, randomUUID() + '.tmp');
    try {
      writeFileSync(temp, bytes, { mode: 0o600 });
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }
  return { content: [
    { type: 'image', mimeType: 'image/png', data: bytes.toString('base64') },
    { type: 'text', text: '龙娘三视参考图，生图工具可读取：' + path },
  ] };
}
