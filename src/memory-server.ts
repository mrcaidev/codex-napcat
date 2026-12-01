import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { memoryCall, MemoryError, type MemoryTurn } from './memory.ts';
import { Store } from './store.ts';
import { loadPersonaReference, type PersonaReference } from './persona-reference.ts';

const turn: MemoryTurn & { reference?: PersonaReference } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const scope = { type: 'string', enum: turn.group ? ['user', 'group'] : ['user'] };
const id = { type: 'string', description: 'memory_search 或 memory_add 返回的稳定 ID' };
const fields = {
  text: { type: 'string', maxLength: 500, description: '一句可独立理解的事实' },
  keywords: { type: 'array', items: { type: 'string' }, maxItems: 12, description: '可检索的别名和关键词' },
  expires: { type: ['string', 'null'], description: '带时区的 ISO 到期时间，null 表示长期有效' },
  profile: { type: 'boolean', description: '每轮都应考虑的简短要点；false 从画像移除并保留记忆' },
  source_id: { type: 'string', description: '原发言的消息 ID，默认当前触发消息' },
};

function tool(name: string, description: string, properties: Record<string, object>, required: string[]) {
  return { name, description, inputSchema: {
    type: 'object', properties: { scope, ...properties }, required: ['scope', ...required], additionalProperties: false,
  } };
}

const tools = [
  tool('memory_search', '列出或按字面关键词搜索当前用户或群的有效记忆，每页 20 条', {
    query: { type: 'string' }, offset: { type: 'integer', minimum: 0 },
  }, []),
  tool('memory_add', '保存有来源的记忆，可选为画像要点', fields, ['text']),
  tool('memory_update', '按 ID 更新指定字段；可纠正内容、调整到期时间或修改画像', { id, ...fields }, ['id']),
  tool('memory_forget', '删除记忆并撤销出处、清理画像', {
    id, reset_thread: { type: 'boolean', description: '仅在用户明确要求本次聊天也忘掉时设 true；下一轮使用新 Thread' },
  }, ['id']),
  ...(turn.reference ? [{ name: 'persona_reference', description: '查看龙娘本人的三视参考原图，并取得生图工具可读取的本地路径',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } }] : []),
];

async function call(params: { name?: string; arguments?: Record<string, unknown> }) {
  const spec = tools.find(item => item.name === params?.name);
  const args = params?.arguments ?? {};
  try {
    if (!spec || !args || typeof args !== 'object' || Array.isArray(args)) throw new MemoryError('工具或参数无效');
    const schema = spec.inputSchema;
    if (schema.required.some(key => !Object.hasOwn(args, key)) ||
        Object.keys(args).some(key => !Object.hasOwn(schema.properties, key))) throw new MemoryError('参数字段无效');
    if (spec.name === 'persona_reference' && turn.reference) {
      try { return await loadPersonaReference(turn.reference); }
      catch { throw new MemoryError('三视参考图读取失败，本次可参考人设中的文字说明。'); }
    }
    for (const key of ['id', 'source_id', 'query']) {
      if (Object.hasOwn(args, key) && typeof args[key] !== 'string') throw new MemoryError('参数须为文本');
    }
    for (const key of ['profile', 'reset_thread']) {
      if (Object.hasOwn(args, key) && typeof args[key] !== 'boolean') throw new MemoryError('参数须为布尔值');
    }
    const result = memoryCall(turn, spec.name, args);
    if (spec.name === 'memory_forget' && args.reset_thread) {
      const session = turn.group ? 'group:' + turn.group : 'private:' + turn.user;
      const db = new Store(join(turn.state, 'messages.sqlite'));
      try { db.reset(session, turn.seq); } finally { db.close(); }
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error instanceof MemoryError ? error.message : '记忆文件操作失败' }] };
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  let request;
  try { request = JSON.parse(line); }
  catch {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
    continue;
  }
  if (!request || request.id === undefined) continue;
  let result: unknown;
  switch (request.method) {
    case 'initialize': {
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      const requested = request.params?.protocolVersion;
      result = { protocolVersion: versions.includes(requested) ? requested : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'memory', version: '1.0.0' } };
      break;
    }
    case 'ping': result = {}; break;
    case 'tools/list': result = { tools }; break;
    case 'tools/call': result = await call(request.params); break;
  }
  const reply = result === undefined ? { error: { code: -32601, message: 'Method not found' } } : { result };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply }) + '\n');
}
