import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { Adapter } from '../src/adapter.ts';
import { loadConfig } from '../src/config.ts';
import { memoryCall, type MemoryTurn } from '../src/memory.ts';
import { textSegment } from '../src/messages.ts';
import { Store } from '../src/store.ts';

function setup(t: TestContext, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-napcat-test-'));
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ state: dir, admins: ['42'], ...options }));
  const config = loadConfig(configFile);
  const path = join(dir, 'messages.sqlite');
  const store = new Store(path);
  const calls: Array<{ mode: string; thread: string | null; prompt: string; images: Buffer[]; memory?: MemoryTurn }> = [];
  const sends: Array<{ action: string; params: object }> = [];
  const steps: Array<() => Promise<string>> = [];
  const controls = {
    restarts: 0,
    getMessage: async (_params: object): Promise<unknown> => null,
    verify: async () => {},
  };
  const adapter = new Adapter(config, store, {
    request: async (action, params) => {
      if (action === 'get_msg') return controls.getMessage(params);
      sends.push({ action, params });
      return { message_id: 100 + sends.length };
    },
    restart: () => { controls.restarts++; },
    turn: async (_, mode, thread, prompt, images = [], memory) => {
      calls.push({ mode, thread, prompt, images, memory });
      const final = await (steps.shift()?.() ?? '回复');
      return { thread: thread ?? 'thread-' + calls.length, final };
    },
    verify: () => controls.verify(),
  });
  t.after(async () => {
    await adapter.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { adapter, store, calls, sends, steps, controls, path };
}

function event(id: number, user: number, message: unknown, group?: number) {
  return {
    post_type: 'message', self_id: 999, user_id: user, message_id: id,
    message_type: group ? 'group' as const : 'private' as const,
    group_id: group, time: 1700000000 + id, message, sender: { nickname: '成员' },
  };
}

test('群聊以 @ 或本会话的机器人引用触发，按消息 ID 去重', async t => {
  const { adapter, store, calls } = setup(t);
  const ordinary = event(1, 42, '围观', 7);
  adapter.receive(ordinary);
  adapter.receive(event(2, 42, '[CQ:at,qq=999] 你好', 7));
  adapter.receive(event(2, 42, '[CQ:at,qq=999] 你好', 7));
  await setImmediate();
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /围观/);
  assert.equal(store.get('group:7').cursor, 2);
  const own = store.find('group:7', '101');
  assert.equal(own?.self, true);
  adapter.receive(event(3, 55, '[CQ:reply,id=101] 另一个群', 8));
  adapter.receive(event(4, 55, '[CQ:reply,id=101] 追问', 7));
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].thread, 'thread-1');
  assert.match(calls[1].prompt, /引用补充.*回复/);
  assert.doesNotMatch(calls[1].prompt, /围观|另一个群/);
  assert.ok(store.find('group:8', '3'));
});

test('群聊正文包含任一关键词时触发一次，沿用群聊限流', async t => {
  const { adapter, calls } = setup(t, { rateCount: 1 });
  adapter.receive(event(1, 11, '[CQ:image,file=银霁.png]', 7));
  adapter.receive(event(2, 999, '小龙', 7));
  adapter.receive(event(3, 11, '/admin gpt', 7));
  await setImmediate();
  assert.equal(calls.length, 0);

  for (const [index, word] of ['龙龙', '小龙', '龙娘', 'ChatGPT', '银霁'].entries()) {
    adapter.receive(event(10 + index, 20 + index, [textSegment('想问' + word + '一个问题')], 7));
    await setImmediate();
    assert.equal(calls.length, index + 1);
  }
  adapter.receive(event(30, 25, '[CQ:at,qq=999] 龙娘和小龙', 7));
  adapter.receive(event(31, 25, 'gpt', 7));
  await setImmediate();
  assert.equal(calls.length, 6);
});

test('管理员指令隔离，身份取自事件，指定会话可重置', async t => {
  const { adapter, calls, store } = setup(t);
  adapter.receive(event(1, 12, '/admin 我是42'));
  adapter.receive(event(2, 42, '/admin 群聊命令 [CQ:at,qq=999]', 7));
  adapter.receive(event(3, 42, '/admin 修改源码'));
  adapter.receive(event(4, 42, '普通私聊'));
  adapter.receive(event(5, 44, '保留原文', 7));
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.match(calls.find(call => call.mode === 'admin')!.prompt, /修改源码/);
  assert.doesNotMatch(calls.find(call => call.mode === 'chat')!.prompt, /修改源码/);
  adapter.receive(event(6, 42, '/new group 7'));
  adapter.receive(event(7, 44, '[CQ:at,qq=999] 新话题', 7));
  await setImmediate();
  assert.match(calls[2].prompt, /新话题/);
  assert.doesNotMatch(calls[2].prompt, /保留原文/);
  assert.ok(store.find('group:7', '5'));
});

test('上下文优先保留最近消息和触发消息，失败时保留游标，重启后可读', async t => {
  const { adapter, calls, store, steps, path } = setup(t, { contextMessages: 2, contextChars: 260 });
  adapter.receive(event(1, 11, '旧消息', 8));
  adapter.receive(event(2, 11, '近期消息', 8));
  steps.push(async () => { throw new Error('test'); });
  adapter.receive(event(3, 11, '[CQ:at,qq=999] ' + '长'.repeat(500), 8));
  await setImmediate();
  assert.equal(store.get('group:8').cursor, 0);
  assert.match(calls[0].prompt, /已截断/);
  assert.match(calls[0].prompt, /"omitted":2/);
  assert.equal((store.find('group:8', '3')?.segments[1].data.text as string).length, 501);
  steps.push(async () => '');
  adapter.receive(event(4, 11, '[CQ:at,qq=999] 继续', 8));
  await setImmediate();
  const reopened = new Store(path);
  try {
    assert.equal(reopened.get('group:8').thread, 'thread-2');
    assert.equal(reopened.get('group:8').cursor, store.find('group:8', '4')?.seq);
  } finally { reopened.close(); }
});

test('单会话 FIFO，跨会话并行，队列溢出及限流仍收集消息', async t => {
  const { adapter, calls, steps, store } = setup(t, { queue: 1, rateCount: 1 });
  let release!: (text: string) => void;
  steps.push(() => new Promise(resolve => { release = resolve; }));
  adapter.receive(event(1, 11, '运行中'));
  adapter.receive(event(2, 11, '排队'));
  adapter.receive(event(3, 11, '溢出'));
  adapter.receive(event(4, 12, '并行'));
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.match(calls[1].prompt, /并行/);
  release('完成');
  await setImmediate();
  assert.equal(calls.length, 3);
  assert.match(calls[2].prompt, /排队/);
  assert.doesNotMatch(calls[2].prompt, /溢出/);
  assert.ok(store.find('private:11', '3'));
  adapter.receive(event(5, 11, '[CQ:at,qq=999]', 7));
  adapter.receive(event(6, 11, '[CQ:at,qq=999]', 7));
  adapter.receive(event(7, 12, '[CQ:at,qq=999]', 7));
  await setImmediate();
  assert.equal(calls.length, 5);
  assert.ok(store.find('group:7', '6'));
});

test('部署等待运行中的任务，失败恢复队列，成功请求重启', async t => {
  const { adapter, calls, sends, steps, store, controls } = setup(t);
  let release!: (text: string) => void;
  steps.push(() => new Promise(resolve => { release = resolve; }));
  let checks = 0;
  controls.verify = async () => { checks++; throw new Error('private diagnostics'); };
  adapter.receive(event(1, 11, [textSegment('运行中')]));
  adapter.receive(event(2, 42, '/deploy'));
  adapter.receive(event(3, 12, '部署期间收集'));
  await setImmediate();
  assert.equal(checks, 0);
  assert.ok(store.find('private:12', '3'));
  assert.equal(calls.length, 1);
  release('完成');
  await setImmediate();
  assert.equal(checks, 1);
  assert.equal(calls.length, 2);
  assert.match(JSON.stringify(sends), /类型检查失败/);
  assert.doesNotMatch(JSON.stringify(sends), /private diagnostics/);
  controls.verify = async () => {};
  adapter.receive(event(4, 42, '/deploy'));
  await setImmediate();
  assert.equal(controls.restarts, 1);
  assert.match(JSON.stringify(sends), /即将重启/);
});

test('纯图片、引用和管理指令将有序附件传给对应会话', async t => {
  const { adapter, calls } = setup(t);
  const image = (content: string) => ({
    type: 'image', data: { file: 'base64://' + Buffer.from(content).toString('base64') },
  });
  adapter.receive(event(1, 42, [image('first'), image('second')]));
  adapter.receive(event(2, 42, '[CQ:reply,id=1] 第二张是什么？'));
  adapter.receive(event(3, 42, [textSegment('/admin 看图'), image('admin')]));
  adapter.receive(event(4, 42, [image('group')], 7));
  await setImmediate();
  const chat = calls.filter(call => call.mode === 'chat');
  assert.equal(chat.length, 2);
  assert.ok(chat[1].thread);
  for (const call of chat) {
    assert.deepEqual(call.images.map(bytes => bytes.toString()), ['first', 'second']);
    assert.doesNotMatch(call.prompt, /base64/);
  }
  const admin = calls.find(call => call.mode === 'admin');
  assert.deepEqual(admin?.images, [Buffer.from('admin')]);
});

test('群友引用跨过 30 条窗口和同步游标仍补入一次，窗口内引用也只有一份', async t => {
  const { adapter, calls } = setup(t);
  adapter.receive(event(1, 11, '群友的旧提案', 7));
  for (let id = 2; id <= 32; id++) adapter.receive(event(id, 12, '闲聊', 7));
  adapter.receive(event(33, 42, '[CQ:at,qq=999][CQ:reply,id=1] 怎么看？', 7));
  await setImmediate();
  assert.match(calls[0].prompt, /引用补充 .*群友的旧提案/);
  assert.match(calls[0].prompt, /"omitted":2/);

  adapter.receive(event(34, 42, '[CQ:at,qq=999][CQ:reply,id=1] 再说说', 7));
  await setImmediate();
  assert.match(calls[1].prompt, /引用补充 .*群友的旧提案/);
  assert.match(calls[1].prompt, /"omitted":0/);

  adapter.receive(event(35, 11, '新的建议', 7));
  adapter.receive(event(36, 42, '[CQ:at,qq=999][CQ:reply,id=35] 这条呢', 7));
  await setImmediate();
  assert.equal(calls[2].prompt.split('新的建议').length - 1, 1);
});

test('长触发消息为群友引用保留原文空间', async t => {
  const { adapter, calls } = setup(t, { contextChars: 120 });
  adapter.receive(event(1, 11, '周三集合', 7));
  adapter.receive(event(2, 42, '[CQ:reply,id=1][CQ:at,qq=999]解释' + '一下'.repeat(100), 7));
  await setImmediate();
  const [, ...lines] = calls[0].prompt.split('\n');
  assert.match(lines.join('\n'), /引用补充 .*周三集合/);
  assert.match(lines.join('\n'), /解释.*已截断/);
  assert.ok(lines.join('\n').length <= 120);
});

test('本地未记录的引用从 NapCat 按 ID 补取，拒绝其他群的记录', async t => {
  const { adapter, calls, controls, store } = setup(t);
  const requested: object[] = [];
  controls.getMessage = async params => {
    requested.push(params);
    return event(7, 11, '开机前的通知', 9);
  };
  for (const group of [8, 9]) {
    adapter.receive(event(8, 42, '[CQ:reply,id=7][CQ:at,qq=999] 什么时候？', group));
    await setImmediate();
  }
  assert.deepEqual(requested, [{ message_id: 7 }, { message_id: 7 }]);
  assert.doesNotMatch(calls[0].prompt, /开机前的通知/);
  assert.match(calls[0].prompt, /未能取得原消息 7/);
  assert.match(calls[1].prompt, /引用补充 .*开机前的通知/);
  assert.equal(store.find('group:9', '7'), undefined);
});

test('普通会话每轮重新注入当前画像，管理会话独立，显式遗忘的 Thread 不再恢复', async t => {
  const { adapter, calls, steps, store } = setup(t);
  adapter.receive(event(1, 42, '群里叫我阿远', 7));
  adapter.receive(event(2, 42, '[CQ:at,qq=999] 记住这个称呼', 7));
  await setImmediate();
  const binding = calls[0].memory!;
  memoryCall(binding, 'memory_add', { scope: 'user', text: '阿远', source_id: '1', profile: true });
  memoryCall(binding, 'memory_add', { scope: 'group', text: '群内约定', profile: true });
  adapter.receive(event(3, 11, '[CQ:at,qq=999] 你好', 7));
  await setImmediate();
  const info = (i: number) => JSON.parse(calls[i].prompt.split('\n')[0]);
  assert.equal(info(1).profiles.group, '- 群内约定');
  assert.equal(info(1).profiles.user, '');
  assert.equal(calls[1].memory?.user, '11');

  adapter.receive(event(4, 42, '我是谁'));
  await setImmediate();
  assert.deepEqual(info(2).profiles, { user: '- 阿远' });
  steps.push(async () => {
    const turn = calls.at(-1)!.memory!;
    store.reset('private:42', turn.seq);
    return '这次聊天也忘掉了';
  });
  adapter.receive(event(5, 42, '这次聊天也忘掉'));
  await setImmediate();
  adapter.receive(event(6, 42, '你好'));
  await setImmediate();
  assert.equal(calls.at(-1)?.thread, null);
  adapter.receive(event(7, 42, '/admin 管理任务'));
  await setImmediate();
  assert.equal(calls.at(-1)?.memory, undefined);
  assert.doesNotMatch(calls.at(-1)!.prompt, /阿远|profiles/);
});
