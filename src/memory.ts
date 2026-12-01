import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Message, Saved } from './messages.ts';

export type MemoryTurn = {
  state: string; user: string; group?: string; message: string; seq: number;
  sources: { id: string; sender: string }[];
};

export function bindMemory(state: string, trigger: Saved, context: Message[]): MemoryTurn {
  return {
    state, user: trigger.sender, group: trigger.kind === 'group' ? trigger.peer : undefined,
    message: trigger.id, seq: trigger.seq,
    sources: context.filter(m => !m.self && !m.control && m.session === trigger.session)
      .map(m => ({ id: m.id, sender: m.sender })),
  };
}

type Source = { session: string; message: string; sender: string };
type Fact = { id: string; sources: Source[]; text: string; keywords: string[]; expires?: string };
type Removed = { id: string; sources: Source[]; forgotten: true };
type Entry = Fact | Removed;
type Snapshot = { entries: Entry[]; profile: string[] };
type Args = Record<string, unknown>;

export class MemoryError extends Error {}
function invalid(message: string): never { throw new MemoryError(message); }

function directory(turn: MemoryTurn, scope: unknown) {
  if (scope === 'user' && /^\d+$/.test(turn.user)) return join(turn.state, 'memory/users', turn.user);
  if (scope === 'group' && turn.group && /^\d+$/.test(turn.group)) return join(turn.state, 'memory/groups', turn.group);
  return invalid('此会话无法使用该记忆范围');
}

function read(path: string) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function atomicWrite(path: string, content: string) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function publish(dir: string, snapshot: Snapshot) {
  atomicWrite(join(dir, 'memories.jsonl'), snapshot.entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  atomicWrite(join(dir, 'profile.md'), snapshot.profile.map(line => line + '\n').join(''));
  rmSync(join(dir, '.pending.json'), { force: true });
}

// Both the adapter and per-turn MCP processes use the same kernel lock. On a
// process exit the lock is released and the next reader completes any pending pair of writes.
function withLock<T>(dir: string, create: boolean, visit: () => T): T {
  if (!create && !existsSync(dir)) return visit();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(dir, 'r');
  try {
    const lock = spawnSync('flock', ['-x', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (lock.error || lock.status !== 0) throw new Error('无法锁定记忆文件');
    const pending = join(dir, '.pending.json');
    if (existsSync(pending)) publish(dir, JSON.parse(readFileSync(pending, 'utf8')));
    return visit();
  } finally { closeSync(fd); }
}

function readProfile(dir: string) {
  return read(join(dir, 'profile.md')).split(/\r?\n/).filter(line => line.trim());
}

function withScope<T>(dir: string, mutate: boolean, visit: (snapshot: Snapshot) => T): T {
  return withLock(dir, mutate, () => {
    const snapshot: Snapshot = {
      entries: read(join(dir, 'memories.jsonl')).split('\n').filter(line => line.trim()).map(line => JSON.parse(line)),
      profile: readProfile(dir),
    };
    const result = visit(snapshot);
    if (mutate) {
      atomicWrite(join(dir, '.pending.json'), JSON.stringify(snapshot));
      publish(dir, snapshot);
    }
    return result;
  });
}

function active(entry: Entry): entry is Fact {
  return !('forgotten' in entry) && (!entry.expires || Date.parse(entry.expires) > Date.now());
}

const marker = /\s*<!-- memory:([\w-]+)(?: expires:(\S+))? -->\s*$/;
function profileLines(snapshot: Snapshot) {
  const ids = new Set(snapshot.entries.filter(active).map(entry => entry.id));
  return snapshot.profile.filter(line => {
    const id = marker.exec(line)?.[1];
    return !id || ids.has(id);
  });
}

export function memoryProfiles(turn: MemoryTurn) {
  const load = (scope: string) => {
    const dir = directory(turn, scope);
    return withLock(dir, false, () => readProfile(dir).flatMap(line => {
      const expires = marker.exec(line)?.[2];
      return expires && Date.parse(expires) <= Date.now() ? [] : [line.replace(marker, '')];
    }).slice(0, 5).join('\n').slice(0, 200));
  };
  return { user: load('user'), group: turn.group ? load('group') : undefined };
}

function valueText(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\r\n\x00]/.test(value) ||
      value.includes('<!--')) invalid('文本须为单行且在长度限制内');
  return value.trim();
}

function search(dir: string, entries: Entry[], args: Args) {
  let facts = entries.filter(active);
  if (facts.length && args.query !== undefined && args.query !== '') {
    const term = valueText(args.query, 200);
    const file = join(dir, 'memories.jsonl');
    const match = spawnSync('rg', ['--no-config', '--color=never', '-iF', '-e', JSON.stringify(term).slice(1, -1), '--', file],
      { encoding: 'utf8', timeout: 5000, maxBuffer: Math.max(1024 * 1024, statSync(file).size + 1024) });
    const query = term.toLowerCase();
    // Sandboxes without rg or subprocess pipes can still search the loaded records.
    const hits = !match.error && (match.status === 0 || match.status === 1)
      ? new Set(match.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line).id)) : undefined;
    facts = facts.filter(fact => (!hits || hits.has(fact.id)) &&
      [fact.text, ...fact.keywords].some(field => field.toLowerCase().includes(query)));
  }
  facts.reverse();
  const offset = args.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) invalid('无效的分页位置');
  return { total: facts.length, items: facts.slice(offset, offset + 20), next: offset + 20 < facts.length ? offset + 20 : null };
}

export function memoryCall(turn: MemoryTurn, name: string, args: Args): unknown {
  const dir = directory(turn, args.scope);
  if (name === 'memory_search') return withScope(dir, false, snapshot => search(dir, snapshot.entries, args));
  return withScope(dir, true, snapshot => {
    const { entries } = snapshot;
    const current = entries.find(entry => entry.id === args.id);
    if (name === 'memory_forget') {
      if (!current) invalid('找不到这个 ID');
      entries[entries.indexOf(current)] = { id: current.id, sources: current.sources, forgotten: true };
      snapshot.profile = snapshot.profile.filter(line => marker.exec(line)?.[1] !== current.id);
      return { forgotten: current.id };
    }
    if (name !== 'memory_add' && name !== 'memory_update') invalid('未知操作');
    if (name === 'memory_update' && (!current || 'forgotten' in current)) invalid('找不到有效的记忆 ID');
    const source = turn.sources.find(item => item.id === (args.source_id ?? turn.message));
    if (!source || (args.scope === 'user' && source.sender !== turn.user)) invalid('来源必须是本轮对应发言者的消息');
    const evidence: Source = {
      session: turn.group ? 'group:' + turn.group : 'private:' + turn.user, message: source.id, sender: source.sender,
    };
    const sameSource = (item: Source) => item.session === evidence.session && item.message === evidence.message;
    if (entries.some(entry => 'forgotten' in entry && entry.sources.some(sameSource))) invalid('该来源已撤销');
    const prior = current && !('forgotten' in current) ? current : undefined;
    const text = valueText(args.text === undefined ? prior?.text : args.text, 500);
    const identical = entries.find(entry => active(entry) && entry.text === text && entry.sources.some(sameSource));
    const old = name === 'memory_add' && identical && active(identical) ? identical : prior;
    const keys = args.keywords === undefined ? old?.keywords ?? [] : args.keywords;
    if (!Array.isArray(keys) || keys.length > 12) invalid('关键词最多 12 个');
    const keywords = keys.map(key => valueText(key, 60));
    const end = args.expires === undefined ? old?.expires : args.expires;
    if (end != null && (typeof end !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(end) ||
        !Number.isFinite(Date.parse(end)))) invalid('到期时间须为带时区的 ISO 时间');
    const fact: Fact = {
      id: old?.id ?? randomUUID(), text, keywords, expires: end == null ? undefined : new Date(end).toISOString(),
      sources: old?.sources.slice() ?? [],
    };
    if (!fact.sources.some(sameSource)) fact.sources.push(evidence);
    const linked = snapshot.profile.some(line => marker.exec(line)?.[1] === fact.id);
    if (old) entries[entries.indexOf(old)] = fact;
    else entries.push(fact);
    snapshot.profile = profileLines(snapshot).filter(line => marker.exec(line)?.[1] !== fact.id);
    if ((args.profile ?? linked) && active(fact)) {
      const expiry = fact.expires ? ' expires:' + fact.expires : '';
      snapshot.profile.push('- ' + text + ' <!-- memory:' + fact.id + expiry + ' -->');
      const visible = snapshot.profile.map(line => line.replace(marker, '')).join('\n');
      if (snapshot.profile.length > 5 || visible.length > 200) invalid('画像限五行、200 字，请先精简或作为普通记忆保存');
    }
    return { id: fact.id, text: fact.text };
  });
}
