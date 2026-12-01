import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { codexTurn } from '../src/codex.ts';
import { loadConfig } from '../src/config.ts';
import { NapCat } from '../src/napcat.ts';
import { Adapter } from '../src/adapter.ts';
import { Store } from '../src/store.ts';

test('NapCat 匹配 action 回执，断线取消待处理请求并重连', async t => {
  const original = globalThis.WebSocket;
  const sockets: FakeSocket[] = [];
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    frame?: { echo: string; action: string };
    constructor() {
      super();
      sockets.push(this);
    }
    send(body: string) { this.frame = JSON.parse(body); }
    close() { this.dispatchEvent(new Event('close')); }
    receive(data: object) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
    }
  }
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  const seen: unknown[] = [];
  const napcat = new NapCat({
    ws: 'ws://127.0.0.1:6098', reconnectMs: 2, requestTimeoutMs: 200,
  }, event => seen.push(event), 'test-token');
  t.after(() => {
    napcat.stop();
    globalThis.WebSocket = original;
  });
  napcat.start();
  sockets[0].dispatchEvent(new Event('open'));
  const first = napcat.request('send_group_msg', { group_id: 123 });
  sockets[0].receive({ post_type: 'message', message_id: 12 });
  sockets[0].receive({ echo: sockets[0].frame?.echo, status: 'ok', retcode: 0, data: { message_id: 13 } });
  assert.equal(seen.length, 1);
  assert.deepEqual(await first, { message_id: 13 });
  const pending = napcat.request('send_group_msg', {});
  sockets[0].close();
  await assert.rejects(pending, /disconnected/);
  await setTimeout(20);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].frame, undefined);
});

test('Codex 读取最终回复，恢复指定 Thread，并终止超时进程', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'napcat-transport-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const code = join(dir, 'fake-codex');
  const launcher = join(dir, 'codex');
  const configPath = join(dir, 'config.json');
  writeFileSync(code, '#!' + process.execPath + '\n' + `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const prompt = fs.readFileSync(0, 'utf8');
    if (prompt === 'wait') setInterval(() => {}, 100);
    else {
      const admin = prompt === '管理';
      const profile = args.find(arg => arg.startsWith('permissions.napcat.filesystem='));
      if (profile.includes(fs.realpathSync(process.argv[1])) !== admin ||
          args.includes('features.shell_tool=false') === admin ||
          !args.includes('approval_policy="never"')) process.exit(5);
      const chatSettings = ['web_search="live"', 'features.browser_use=true', 'features.in_app_browser=true', 'features.image_generation=true'];
      if (!args.includes('permissions.napcat.network.enabled=' + !admin) ||
          chatSettings.some(setting => args.includes(setting) !== !admin)) process.exit(9);
      const memory = args.find(arg => arg.startsWith('mcp_servers='));
      if (admin ? memory !== undefined : !memory?.includes('memory-server.ts')) process.exit(10);
      if (profile.includes('/persona-reference/') === admin) process.exit(11);
      const imageFlags = args.flatMap((v, i) => v === '-i' ? [i] : []);
      if (prompt === '首轮' || prompt === '第二轮') {
        const contents = imageFlags.map(i => {
          const path = args[i + 1];
          if (!profile.includes(JSON.stringify(path) + ' = "read"') || i < args.indexOf('resume')) process.exit(6);
          return fs.readFileSync(path, 'utf8');
        });
        if (contents.join(' ') !== 'first second' || args.at(-1) !== '-') process.exit(7);
      } else if (imageFlags.length) process.exit(8);
      const thread = args.includes('resume') ? args[args.indexOf('resume') + 1] : 'native-thread';
      console.log(JSON.stringify({type:'thread.started', thread_id:thread}));
      console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message',text:'过程输出'}}));
      console.log(JSON.stringify({type:'turn.completed'}));
      fs.writeFileSync(args[args.indexOf('-o') + 1], '最终回复 ' + prompt);
    }
  `);
  chmodSync(code, 0o700);
  symlinkSync(code, launcher);
  writeFileSync(configPath, JSON.stringify({ state: dir, codex: launcher }));
  const config = loadConfig(configPath);
  config.generatedImagesDir = join(dir, 'generated_images');
  const images = ['first', 'second'].map(value => Buffer.from(value));
  const memory = { state: dir, user: '42', message: '1', seq: 1, sources: [{ id: '1', sender: '42' }] };
  const first = await codexTurn(config, 'chat', null, '首轮', images, memory);
  assert.deepEqual(first, { thread: 'native-thread', final: '最终回复 首轮' });
  const second = await codexTurn(config, 'chat', first.thread, '第二轮', images, memory);
  assert.deepEqual(second, { thread: first.thread, final: '最终回复 第二轮' });
  assert.ok(readdirSync(dir).every(name => !name.startsWith('turn-')));
  const admin = await codexTurn(config, 'admin', null, '管理');
  assert.equal(admin.final, '最终回复 管理');
  config.chat.timeoutMs = 50;
  await assert.rejects(codexTurn(config, 'chat', second.thread, 'wait'), /timeout/);
});

test('生图从 Codex 产物目录发回原会话，续聊只收本轮新图', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'napcat-image-reply-'));
  const launcher = join(dir, 'codex');
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ state: dir, codex: launcher }));
  const config = loadConfig(configFile);
  config.generatedImagesDir = join(dir, 'generated_images');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGNg+A+EDAAH/wH/O8d16wAAAABJRU5ErkJggg==';
  const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const group = join(config.generatedImagesDir, 'group-thread');
  mkdirSync(group, { recursive: true });
  writeFileSync(join(group, 'old.png'), Buffer.from(png, 'base64'));
  writeFileSync(launcher, '#!' + process.execPath + '\n' + `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const info = JSON.parse(fs.readFileSync(0, 'utf8').split('\\n')[0]);
    const thread = info.type + '-thread';
    const folder = path.join(__dirname, 'generated_images', thread);
    fs.mkdirSync(folder, { recursive: true });
    if (info.trigger !== '3') {
      fs.writeFileSync(path.join(folder, 'call_1.png'), Buffer.from('${png}', 'base64'));
      if (info.type === 'group') fs.writeFileSync(path.join(folder, 'call_2.gif'), Buffer.from('${gif}', 'base64'));
      fs.symlinkSync(path.join(folder, 'call_1.png'), path.join(folder, 'link.png'));
      fs.writeFileSync(path.join(folder, 'bogus.png'), 'unrelated data');
    }
    console.log(JSON.stringify({ type: 'thread.started', thread_id: thread }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
    const caption = info.type === 'group' ? '[[QQ_IMAGE]]\\n画好了' : '';
    fs.writeFileSync(args[args.indexOf('-o') + 1], caption);
  `, { mode: 0o700 });
  const store = new Store(':memory:');
  store.advance('group:8', 'group-thread', 0);
  const sends: Array<{ action: string; params: object }> = [];
  // A fresh adapter resumes the same group Thread through the normal entry point.
  async function receive(id: number, group?: number) {
    const adapter = new Adapter(config, store, {
      request: async (action, params) => {
        sends.push({ action, params });
        return { message_id: 100 + id };
      },
      restart: () => assert.fail(),
    });
    adapter.receive({ message_type: group ? 'group' : 'private', post_type: 'message', self_id: 999,
      user_id: 42, group_id: group, message_id: id, message: '龙娘画张图' });
    await adapter.stop();
  }
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  await Promise.all([receive(1, 8), receive(2)]);
  const image = { type: 'image', data: { file: 'base64://' + png } };
  assert.equal(sends.length, 2);
  assert.deepEqual(sends.find(s => s.action === 'send_group_msg')?.params,
    { group_id: 8, message: [{ type: 'text', data: { text: '画好了' } }, image, { type: 'image', data: { file: 'base64://' + gif } }] });
  assert.deepEqual(sends.find(s => s.action === 'send_private_msg')?.params, { user_id: 42, message: [image] });
  assert.deepEqual(store.find('private:42', '102')?.segments, [image]);
  await receive(3, 8);
  assert.deepEqual(sends[2].params, { group_id: 8, message: [{ type: 'text', data: { text: '这次没能读到可发送的生成图片。' } }] });
});
