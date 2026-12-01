import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectImages } from '../src/images.ts';
import { fromEvent } from '../src/messages.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGNg+A+EDAAH/wH/O8d16wAAAABJRU5ErkJggg==', 'base64');
const cdn = 'https://multimedia.nt.qq.com.cn/download?fileid=sample';

function message(...segments: Record<string, string>[]) {
  const parsed = fromEvent({
    post_type: 'message', message_type: 'private', self_id: '1', user_id: '2', message_id: '3',
    message: segments.map(data => ({ type: 'image', data })),
  });
  assert.ok(parsed);
  return { ...parsed.message, seq: 1 };
}

test('QQNT 直链和 CDN 跳转传入原图字节，站外跳转跳过', async t => {
  const urls: string[] = [];
  const first = 'https://gchat.qpic.cn/photo';
  const offsite = 'https://gchat.qpic.cn/offsite';
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    urls.push(url.href);
    if (url.href === first) return Response.redirect(cdn);
    if (url.href === offsite) return Response.redirect('https://example.org/image');
    assert.equal(url.href, cdn);
    return new Response(png, { headers: { 'content-type': 'image/png' } });
  });
  const result = await collectImages([message({ url: cdn }, { url: first }, { url: offsite })],
    async () => assert.fail('unexpected NapCat action'), 100);
  assert.deepEqual(urls, [cdn, first, cdn, offsite]);
  assert.deepEqual(result.images, [png, png]);
  assert.deepEqual(result.attachments.map(item => item.image), [1, 2, null]);
});

test('过期地址和不可用的 file_id 可通过 file 取回图片', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>expired</html>', {
    headers: { 'content-type': 'text/html' },
  }));
  const ids: string[] = [];
  const result = await collectImages([message({ url: cdn, file_id: 'old', file: 'photo.png' })], async (action, params) => {
    assert.equal(action, 'get_image');
    const { file } = params as { file: string };
    ids.push(file);
    if (file === 'old') throw new Error('expired');
    return { base64: 'data:image/png;base64,' + png.toString('base64') };
  }, 100);
  assert.deepEqual(ids, ['old', 'photo.png']);
  assert.deepEqual(result.images, [png]);
});
