import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';

// Local Codex names each native artifact generated_images/<thread-id>/<call-id>.<format>.
function artifactNames(root: string, thread: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(thread)) throw new Error('invalid thread');
  const dir = join(root, thread);
  try {
    if (!lstatSync(root).isDirectory() || !lstatSync(dir).isDirectory()) throw new Error('invalid image directory');
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^[a-zA-Z0-9_-]+\.(png|gif)$/.test(entry.name))
      .map(entry => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function trackGeneratedImages(root: string, thread: string | null) {
  let previous: Set<string> | undefined;
  try {
    previous = new Set(thread ? artifactNames(root, thread) : []);
  } catch { console.warn('无法读取 Codex 生图目录，本轮跳过图片收集'); }

  return (id: string) => {
    const images: Buffer[] = [];
    if (!previous || (thread && thread !== id)) return images;
    try {
      const dir = join(root, id);
      const files = artifactNames(root, id).filter(name => !previous.has(name))
        .map(name => ({ name, time: lstatSync(join(dir, name)).mtimeMs }))
        .sort((a, b) => a.time - b.time || a.name.localeCompare(b.name));
      let remaining = 32 * 1024 * 1024;
      for (const { name } of files) {
        const fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > remaining) continue;
          const bytes = Buffer.alloc(stat.size);
          let pos = 0;
          while (pos < bytes.length) {
            const count = readSync(fd, bytes, pos, bytes.length - pos, pos);
            if (!count) break;
            pos += count;
          }
          if (pos !== bytes.length) continue;
          const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
          const gif = /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6));
          if (!png && !gif) continue;
          images.push(bytes);
          remaining -= bytes.length;
        } finally { closeSync(fd); }
      }
      if (files.length) console.info(`本轮生成图片读取 ${images.length}/${files.length} 张`);
    } catch { console.warn('读取本轮生成图片失败'); }
    return images;
  };
}
