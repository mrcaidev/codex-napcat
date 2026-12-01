import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { memoryCall, memoryProfiles, type MemoryTurn } from '../src/memory.ts';
import { Store } from '../src/store.ts';
import { bindPersonaReference, loadPersonaReference } from '../src/persona-reference.ts';

function fixture(t: TestContext): MemoryTurn {
  const state = mkdtempSync(join(tmpdir(), 'napcat-memory-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  return { state, user: '42', group: '7', seq: 20, message: '3', sources: [{ id: '3', sender: '42' }, { id: '2', sender: '11' }] };
}
const server = join(import.meta.dirname, '../src/memory-server.ts');
const request = (method: string, params = {}) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n';

test('用户画像共享、群画像隔离，搜索别名、纠正、到期、撤销来源', t => {
  const group = fixture(t);
  const dm = { ...group, group: undefined };
  const call = (name: string, args: object) => memoryCall(group, name, { scope: 'user', ...args }) as { id: string; total: number };
  const user = call('memory_add', { text: '叫我阿远', keywords: ['昵称'], profile: true });
  assert.equal(call('memory_add', { text: '叫我阿远', profile: true }).id, user.id);
  const shared = call('memory_add', { scope: 'group', text: '搬家指项目迁移', profile: true, source_id: '2' });
  assert.ok(shared.id);
  assert.match(memoryProfiles(dm).user, /阿远/);
  assert.equal(memoryProfiles(dm).group, undefined);
  assert.match(memoryProfiles({ ...group, user: '11' }).group!, /搬家/);
  assert.equal(memoryProfiles({ ...group, group: '6' }).group, '');
  assert.throws(() => memoryCall(dm, 'memory_search', { scope: 'group' }));
  assert.throws(() => call('memory_add', { text: '他人自述', source_id: '2' }));
  assert.equal(call('memory_search', { query: '昵称' }).total, 1);
  assert.equal(call('memory_search', { query: '.*' }).total, 0);
  call('memory_update', { id: user.id, text: '叫我小远' });
  assert.match(memoryProfiles(dm).user, /小远/);
  assert.doesNotMatch(memoryProfiles(dm).user, /阿远|<!--/);
  call('memory_add', { text: '临时出差', expires: '2001-01-01T00:00:00Z', profile: true });
  assert.doesNotMatch(memoryProfiles(dm).user, /出差/);
  assert.equal(call('memory_search', { query: '出差' }).total, 0);
  call('memory_forget', { id: user.id });
  assert.equal(memoryProfiles(dm).user, '');
  assert.throws(() => call('memory_add', { text: '旧消息里叫他小远' }), /撤销/);
  assert.doesNotMatch(readFileSync(join(dm.state, 'memory/users/42/memories.jsonl'), 'utf8'), /阿远|小远|昵称/);
});

test('MCP 协商、作用域校验、读取人设参考图和显式忘掉当前 Thread', async t => {
  const turn = fixture(t);
  const reference = bindPersonaReference(join(import.meta.dirname, '../persona.md'), turn.state)!;
  assert.equal(reference.url, 'https://media.genderswapai.com/public-media/v1/0c9b7675ca70c5ea3c3b/images/ai-gijinka-turnarounds/gpt.png');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGNg+A+EDAAH/wH/O8d16wAAAABJRU5ErkJggg==';
  let available = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, reference.url);
    return new Response(available ? Buffer.from(png, 'base64') : 'unavailable');
  });
  await assert.rejects(loadPersonaReference(reference), /invalid PNG/);
  available = true;
  await loadPersonaReference(reference);
  const binding = join(turn.state, 'binding.json');
  writeFileSync(binding, JSON.stringify({ ...turn, reference }));
  const { id } = memoryCall(turn, 'memory_add', { scope: 'user', text: '旧称呼' }) as { id: string };
  const rpc = (name: string, args: object) => request('tools/call', { name, arguments: args });
  const requests = join(turn.state, 'requests');
  writeFileSync(requests,
    request('initialize', { protocolVersion: '2025-06-18' }) + request('tools/list') +
    rpc('memory_search', { scope: 'user', user: '123' }) +
    rpc('memory_forget', { scope: 'user', id, reset_thread: true }) +
    rpc('persona_reference', {}) + rpc('persona_reference', { url: 'https://example.org/' }));
  const stdin = openSync(requests, 'r');
  const output = join(turn.state, 'replies');
  const stdout = openSync(output, 'w');
  try {
    const run = spawnSync(process.execPath, [server, binding], { stdio: [stdin, stdout, 'inherit'], timeout: 6000 });
    assert.equal(run.status, 0);
  } finally { closeSync(stdin); closeSync(stdout); }
  const replies = readFileSync(output, 'utf8').trim().split('\n').map(line => JSON.parse(line).result);
  assert.equal(replies[0].protocolVersion, '2025-06-18');
  assert.deepEqual(replies[1].tools.map((tool: { name: string }) => tool.name),
    ['memory_search', 'memory_add', 'memory_update', 'memory_forget', 'persona_reference']);
  assert.equal(replies[2].isError, true);
  assert.deepEqual(JSON.parse(replies[3].content[0].text), { forgotten: id });
  assert.deepEqual(replies[4].content[0], { type: 'image', mimeType: 'image/png', data: png });
  assert.ok(replies[4].content[1].text.endsWith(join(reference.directory, 'portrait.png')));
  assert.equal(replies[5].isError, true);
  const store = new Store(join(turn.state, 'messages.sqlite'));
  try { assert.deepEqual({ ...store.get('group:7') }, { thread: null, cursor: turn.seq, floor: turn.seq }); }
  finally { store.close(); }
});

test('并行 MCP 进程更新同一用户文件时保留各自的写入', async t => {
  const turn = fixture(t);
  await Promise.all(Array.from({ length: 4 }, async (_, index) => {
    const binding = join(turn.state, 'binding-' + index);
    writeFileSync(binding, JSON.stringify({ ...turn, group: String(10 + index) }));
    const input = binding + '.request';
    writeFileSync(input, request('tools/call', { name: 'memory_add', arguments: { scope: 'user', text: '事实' + index } }));
    const fd = openSync(input, 'r');
    try {
      const child = spawn(process.execPath, [server, binding], { stdio: [fd, 'ignore', 'inherit'] });
      assert.equal((await once(child, 'close'))[0], 0);
    } finally { closeSync(fd); }
  }));
  assert.equal((memoryCall(turn, 'memory_search', { scope: 'user' }) as { total: number }).total, 4);
});

test('每轮读取手改画像，过滤已到期的画像行，访问时完成中断的更新', t => {
  const turn = fixture(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const path = join(turn.state, 'memory/users/42');
  memoryCall(turn, 'memory_add', { scope: 'user', text: '本周出差', profile: true,
    expires: new Date(now + 1000).toISOString() });
  assert.match(memoryProfiles(turn).user, /本周出差/);
  t.mock.method(Date, 'now', () => now + 2000);
  assert.equal(memoryProfiles(turn).user, '');
  writeFileSync(join(path, 'profile.md'), '- 喜欢短答\n');
  assert.match(memoryProfiles(turn).user, /喜欢短答/);
  writeFileSync(join(path, '.pending.json'), JSON.stringify({ entries: [], profile: ['- 新画像'] }));
  assert.equal(memoryProfiles(turn).user, '- 新画像');
  assert.equal(readFileSync(join(path, 'memories.jsonl'), 'utf8'), '');
  assert.throws(() => memoryCall(turn, 'memory_add', { scope: 'user', text: '长'.repeat(201), profile: true }), /精简/);
  assert.equal(readFileSync(join(path, 'memories.jsonl'), 'utf8'), '');
  assert.equal(memoryProfiles(turn).user, '- 新画像');
});
