import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { trackGeneratedImages } from './generated-images.ts';
import { bindPersonaReference } from './persona-reference.ts';
import type { MemoryTurn } from './memory.ts';
import type { Config } from './config.ts';

const tomlString = (value: string) => JSON.stringify(value).replaceAll('\u007f', '\\u007f');

export function runProcess(
  executable: string, args: string[], cwd: string, timeoutMs: number,
  io?: { stdin: number; stdout: number; env: NodeJS.ProcessEnv },
) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd, env: io?.env, detached: true, stdio: [io?.stdin ?? 'ignore', io?.stdout ?? 'ignore', 'ignore'],
    });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    }, timeoutMs);
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timeout);
      if (code === 0 && !timedOut) resolve();
      else reject(new Error(timedOut ? 'timeout' : 'exit ' + code));
    });
  });
}

export async function codexTurn(config: Config, mode: 'chat' | 'admin', thread: string | null, prompt: string, images: Buffer[] = [], memory?: MemoryTurn) {
  const agent = config[mode];
  const filesystem = ['":minimal" = "read"'];
  if (agent.filesystem !== 'none') {
    filesystem.push(`${tomlString(agent.cwd)} = "${agent.filesystem}"`);
  }
  const nodeBin = dirname(realpathSync(process.execPath));
  if (mode === 'admin') {
    // bwrap re-executes the Codex binary inside the sandbox before launching the shell.
    const npmPackage = join(nodeBin, '..', 'lib', 'node_modules', 'npm');
    const runtimePaths = [realpathSync(config.codex), nodeBin];
    if (existsSync(npmPackage)) runtimePaths.push(realpathSync(npmPackage));
    for (const path of new Set(runtimePaths)) {
      if (agent.filesystem === 'none' || path !== agent.cwd) {
        filesystem.push(tomlString(path) + ' = "read"');
      }
    }
  }
  const settings: Record<string, string> = {
    approval_policy: '"never"',
    model_reasoning_effort: tomlString(agent.effort),
    'features.memories': 'false',
    'memories.use_memories': 'false',
    'memories.generate_memories': 'false',
    default_permissions: '"napcat"',
    'permissions.napcat.network.enabled': String(mode === 'chat'),
  };
  if (mode === 'admin') {
    settings.allow_login_shell = 'false';
    settings['shell_environment_policy.set.PATH'] = tomlString(
      [nodeBin, '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
    );
  }
  if (mode === 'chat') Object.assign(settings, {
    model_instructions_file: tomlString(config.persona),
    web_search: '"live"',
    'features.shell_tool': 'false',
    'features.view_image': 'false',
    'features.image_generation': 'true',
    'features.shell_snapshot': 'false',
    'features.hooks': 'false',
    'features.plugins': 'false',
    'features.apps': 'false',
    'features.multi_agent': 'false',
    'features.multi_agent_v2': 'false',
    'features.browser_use': 'true',
    'features.in_app_browser': 'true',
    'features.computer_use': 'false',
    'features.skill_mcp_dependency_install': 'false',
  });
  const args = ['exec', '--skip-git-repo-check', '--strict-config', '--ignore-user-config', '--ignore-rules',
    '-C', agent.cwd, '-m', agent.model, '--json'];
  for (const [key, value] of Object.entries(settings)) args.push('-c', key + '=' + value);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('NAPCAT_') || key === 'OPENAI_API_KEY' || key === 'CODEX_API_KEY') delete env[key];
  }
  const outputDir = mkdtempSync(join(config.state, 'turn-'));
  const output = join(outputDir, 'final.txt');
  args.push('-o', output);
  let id = thread ?? '';
  let completed = false;
  try {
    if (mode === 'chat') {
      let servers = '{}';
      const instructions = [
        '用户要求画图或改图时，调用原生生图工具。工具成功后，适配器会把本轮新图发回当前 QQ 会话。最终回复第一行写 [[QQ_IMAGE]]，后面可附简短配文，省略本地路径。工具失败时说明原因。',
      ];
      if (memory) {
        instructions.push(
          '每轮参考本轮 profiles.user（属于 profileUser）和 profiles.group，将其作为背景事实。',
          'user 记忆跨私聊群聊共享，group 仅用于当前群。普通寒暄可直接回答，涉及旧事或查看记忆时调用 memory_search，可按别名查找及翻页。',
          '明确的称呼、偏好、群内术语和约定用 memory_add 保存；每轮都应考虑的简短要点设 profile=true，临时事项填 expires。',
          '按原发言指定 source_id，引用他人的话不能当作当前用户的自述。先查询已有 ID 再用 memory_update 纠正或用 memory_forget 遗忘。',
          '指代不清时询问，只在用户明确要求当前聊天也忘掉时设置 reset_thread。工具成功后才能确认保存、修改或遗忘。',
        );
        const binding = join(outputDir, 'memory-turn.json');
        const reference = bindPersonaReference(config.persona, config.state);
        if (reference) filesystem.push(tomlString(reference.directory) + ' = "read"');
        writeFileSync(binding, JSON.stringify({ ...memory, reference }), { mode: 0o600 });
        const server = join(import.meta.dirname, 'memory-server' + extname(import.meta.filename));
        const launchArgs = [server, binding].map(tomlString).join(', ');
        servers = '{ memory = { command = ' + tomlString(process.execPath) + ', args = [' + launchArgs +
          '], default_tools_approval_mode = "approve" } }';
      }
      args.push('-c', 'developer_instructions=' + tomlString(instructions.join('\n')));
      args.push('-c', 'mcp_servers=' + servers);
    }
    const paths = images.map((image, index) => {
      const path = join(outputDir, 'image-' + (index + 1));
      writeFileSync(path, image, { mode: 0o600 });
      filesystem.push(tomlString(path) + ' = "read"');
      return path;
    });
    args.push('-c', 'permissions.napcat.filesystem={ ' + filesystem.join(', ') + ' }');
    if (thread) args.push('resume', thread);
    for (const path of paths) args.push('-i', path);
    args.push('--', '-');
    const input = join(outputDir, 'input.txt');
    const events = join(outputDir, 'events.jsonl');
    const collectGenerated = mode === 'chat' ? trackGeneratedImages(config.generatedImagesDir, thread) : undefined;
    writeFileSync(input, prompt);
    const stdin = openSync(input, 'r');
    try {
      const stdout = openSync(events, 'w', 0o600);
      try {
        await runProcess(config.codex, args, agent.cwd, agent.timeoutMs, { stdin, stdout, env });
      } finally { closeSync(stdout); }
    } finally { closeSync(stdin); }
    for (const line of readFileSync(events, 'utf8').split('\n')) {
      try {
        const event = JSON.parse(line);
        if (event.type === 'thread.started' && typeof event.thread_id === 'string') id = event.thread_id;
        if (event.type === 'turn.completed') completed = true;
      } catch { /* Ignore non-JSON diagnostics. */ }
    }
    if (!id || !completed || (thread && id !== thread)) throw new Error('incomplete Codex turn');
    let final = '';
    try { final = readFileSync(output, 'utf8').trim(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const generatedImages = collectGenerated?.(id);
    if (collectGenerated && /^\[\[QQ_IMAGE\]\][ \t]*(?:\r?\n|$)/.test(final)) {
      final = generatedImages?.length ? final.slice('[[QQ_IMAGE]]'.length).trim() : '这次没能读到可发送的生成图片。';
    }
    return { thread: id, final, ...(generatedImages?.length ? { generatedImages } : {}) };
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
  }
}
