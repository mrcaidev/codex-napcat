import { readFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

type Agent = {
  model: string;
  effort: string;
  cwd: string;
  timeoutMs: number;
  filesystem: 'none' | 'read' | 'write';
};

export function loadConfig(file = process.env.NAPCAT_ADAPTER_CONFIG ?? 'config.json') {
  const root = realpathSync('.');
  const input = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!existsSync(file) && process.env.NAPCAT_ADAPTER_CONFIG) throw new Error('配置文件不存在');
  const state = resolve(input.state ?? join(homedir(), '.local/state/codex-napcat'));
  const config = {
    ws: 'ws://127.0.0.1:6098',
    admins: ['1577211659'],
    timezone: 'Asia/Shanghai',
    concurrency: 4,
    queue: 5,
    contextMessages: 30,
    contextChars: 12000,
    rateWindowMs: 30000,
    rateCount: 3,
    reconnectMs: 2000,
    requestTimeoutMs: 10000,
    deployTimeoutMs: 180000,
    codex: join(homedir(), '.local/bin/codex'),
    persona: 'persona.md',
    ...input,
    root,
    state,
    generatedImagesDir: join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'generated_images'),
    chat: {
      model: 'gpt-6.2-sol', effort: 'low', cwd: join(state, 'chat-workspace'),
      timeoutMs: 120000, filesystem: 'none', ...input.chat,
    } as Agent,
    admin: {
      model: 'gpt-6.2-astra', effort: 'high', cwd: root,
      timeoutMs: 1800000, filesystem: 'write', ...input.admin,
    } as Agent,
  } as {
    ws: string; admins: string[]; timezone: string; concurrency: number; queue: number;
    contextMessages: number; contextChars: number; rateWindowMs: number; rateCount: number;
    reconnectMs: number; requestTimeoutMs: number; deployTimeoutMs: number;
    codex: string; persona: string; root: string; state: string; generatedImagesDir: string; chat: Agent; admin: Agent;
  };

  for (const value of [config.concurrency, config.queue, config.contextMessages, config.contextChars,
    config.rateWindowMs, config.rateCount, config.reconnectMs, config.requestTimeoutMs,
    config.deployTimeoutMs, config.chat.timeoutMs, config.admin.timeoutMs]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('配置中的限制必须为正整数');
  }
  if (config.contextChars < 80) throw new Error('contextChars 至少为 80');
  if (!Array.isArray(config.admins) || config.admins.some(id => !/^\d+$/.test(String(id)))) {
    throw new Error('管理员 QQ 号无效');
  }
  config.admins = config.admins.map(String);
  new Intl.DateTimeFormat('zh-CN', { timeZone: config.timezone });
  if (!['ws:', 'wss:'].includes(new URL(config.ws).protocol)) throw new Error('WebSocket URL 无效');

  const within = (parent: string, child: string) => {
    const path = relative(parent, child);
    return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('../'));
  };
  mkdirSync(state, { recursive: true, mode: 0o700 });
  config.state = realpathSync(state);
  if (within(root, config.state)) throw new Error('状态目录必须在源码目录之外');
  config.chat.cwd = resolve(config.chat.cwd);
  mkdirSync(config.chat.cwd, { recursive: true, mode: 0o700 });
  config.chat.cwd = realpathSync(config.chat.cwd);
  config.admin.cwd = realpathSync(resolve(config.admin.cwd));
  config.persona = realpathSync(resolve(config.persona));
  const privateWorkspace = config.chat.cwd;
  if (privateWorkspace === join(config.state, 'memory') || dirname(privateWorkspace) !== config.state || within(root, privateWorkspace) ||
    within(privateWorkspace, root) || within(privateWorkspace, config.admin.cwd) ||
    within(config.admin.cwd, privateWorkspace)) {
    throw new Error('普通聊天工作目录必须是独立的状态子目录');
  }
  if (!['none', 'read'].includes(config.chat.filesystem) ||
    !['none', 'read', 'write'].includes(config.admin.filesystem)) {
    throw new Error('工作目录权限无效');
  }
  return config;
}

export type Config = ReturnType<typeof loadConfig>;
