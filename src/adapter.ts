import type { Config } from './config.ts';
import { chatPrompt } from './context.ts';
import { codexTurn, runProcess } from './codex.ts';
import { fromEvent, mentions, plainText, replyId, textSegment, type Message, type Saved } from './messages.ts';
import { collectImages } from './images.ts';
import { Scheduler, SlidingWindow } from './scheduler.ts';
import { Store } from './store.ts';

const groupKeyword = /龙龙|小龙|龙娘|gpt|银霁/i;

type Dependencies = {
  request(action: string, params: object): Promise<unknown>;
  restart(): void;
  turn?: typeof codexTurn;
  verify?: () => Promise<void>;
};

export class Adapter {
  private chat: Scheduler;
  private admin: Scheduler;
  private limiter: SlidingWindow;
  private deploying?: Promise<void>;
  private stopping = false;
  private selfId = '';

  private config: Config;
  private store: Store;
  private deps: Dependencies;

  constructor(config: Config, store: Store, deps: Dependencies) {
    this.config = config;
    this.store = store;
    this.deps = deps;
    const taskError = () => console.error('任务执行失败');
    this.chat = new Scheduler(config.concurrency, config.queue, taskError);
    this.admin = new Scheduler(1, config.queue, taskError);
    this.limiter = new SlidingWindow(config.rateWindowMs, config.rateCount);
  }

  receive(event: Parameters<typeof fromEvent>[0]) {
    const parsed = fromEvent(event);
    if (!parsed) return;
    const { message, selfId } = parsed;
    this.selfId = selfId;
    const text = plainText(message);
    message.control = !message.self && text.startsWith('/');
    const saved = this.store.put(message);
    if (!saved && message.self) this.store.updateOutbound(message);
    if (!saved || message.self || this.stopping) return;
    if (message.control) {
      if (message.kind === 'private' && this.config.admins.includes(message.sender)) {
        this.command(saved, text);
      }
      return;
    }
    const quoted = replyId(message) && this.store.find(message.session, replyId(message));
    const tagged = mentions(message, selfId) || Boolean(quoted && quoted.self);
    if (message.kind === 'group' && !tagged && !groupKeyword.test(text)) return;
    if (!text && !tagged && !replyId(message) &&
      !message.segments.some(part => part.type === 'at' || part.type === 'image')) return;
    if (message.kind === 'group' && !this.limiter.allow(message.session + ':' + message.sender)) {
      console.info('群聊回复已限流');
      return;
    }
    this.enqueue(this.chat, message.session, () => this.turn(saved, 'chat'));
  }

  private enqueue(scheduler: Scheduler, key: string, task: () => Promise<void>) {
    if (!scheduler.add(key, task)) console.warn('会话队列已满，跳过回复');
  }

  private command(message: Saved, text: string) {
    const [command, ...words] = text.split(/\s+/);
    const argument = words.join(' ');
    if (command === '/admin' && (argument || message.segments.some(part => part.type === 'image'))) {
      this.enqueue(this.admin, message.session, () =>
        this.turn(message, 'admin', text.slice(command.length).trim()));
    } else if (command === '/new') {
      const target = argument || 'private';
      this.reset(message, target);
    } else if (command === '/deploy' && !argument && !this.deploying) {
      this.chat.pause();
      this.admin.pause();
      this.deploying = this.deploy(message).finally(() => { this.deploying = undefined; });
    }
  }

  private reset(message: Saved, target: string) {
    const directed = /^(group|private) (\d+)$/.exec(target);
    const targetSession = directed ? directed[1] + ':' + directed[2] : message.session;
    if (!directed && target !== 'admin' && target !== 'private') return;
    const isAdmin = target === 'admin';
    const key = isAdmin ? 'admin:' + message.peer : targetSession;
    const through = targetSession === message.session ? message.seq : this.store.latest(targetSession);
    this.enqueue(isAdmin ? this.admin : this.chat, targetSession, async () => {
      this.store.reset(key, through);
      console.info('会话已重置');
      await this.send(message, '会话已重置。');
    });
  }

  private async resolveQuote(trigger: Saved, floor: number): Promise<(Message & { seq?: number }) | undefined> {
    const id = replyId(trigger);
    if (!id || id === trigger.id) return;
    const saved = this.store.find(trigger.session, id);
    if (saved) return saved.seq > floor && saved.seq < trigger.seq && !saved.control ? saved : undefined;

    try {
      const numericId = Number(id);
      const result = await this.deps.request('get_msg', { message_id: Number.isSafeInteger(numericId) ? numericId : id }) as
        Parameters<typeof fromEvent>[0] | null;
      if (!result || String(result.message_id) !== id) return;
      const sent = Number(result.time) * 1000;
      if (!(sent > 0 && sent <= trigger.time)) return;
      const parsed = fromEvent({ ...result, user_id: result.user_id ?? result.sender?.user_id,
        self_id: this.selfId, post_type: 'message' });
      const quote = parsed?.message;
      if (!quote || quote.session !== trigger.session || !quote.segments.length ||
        (!quote.self && plainText(quote).startsWith('/'))) return;
      if (floor && quote.time <= this.store.timeAt(trigger.session, floor)) return;
      return quote;
    } catch {
      return;
    }
  }

  private async turn(message: Saved, mode: 'chat' | 'admin', instruction?: string) {
    const key = mode === 'admin' ? 'admin:' + message.peer : message.session;
    const state = this.store.get(key);
    if (message.seq <= state.cursor) return;
    const input = instruction === undefined
      ? chatPrompt(this.store, this.config, message, state.cursor, await this.resolveQuote(message, state.floor))
      : { messages: [message], memory: undefined, prompt: JSON.stringify({
        now: new Date().toISOString(), timezone: this.config.timezone, type: message.kind,
        session: message.session, qq: message.sender, nickname: message.nickname,
        sent: new Date(message.time).toISOString(), instruction,
      }) };
    console.info(mode === 'admin' ? '开始管理任务' : '开始聊天任务');
    try {
      const { images, attachments } = await collectImages(input.messages, this.deps.request, this.config.requestTimeoutMs);
      if (attachments.length) {
        const bytes = images.reduce((total, image) => total + image.length, 0);
        console.info(`本轮图片附件读取 ${images.length}/${attachments.length} 张，共 ${bytes} 字节`);
      }
      const prompt = attachments.length
        ? input.prompt + '\n' + JSON.stringify({ attachments, note: 'image 为本轮附件序号，null 表示图片未能读取。' })
        : input.prompt;
      const result = await (this.deps.turn ?? codexTurn)(this.config, mode, state.thread, prompt, images, input.memory);
      // memory_forget may have explicitly reset this thread during the turn.
      if (this.store.get(key).floor < message.seq) this.store.advance(key, result.thread, message.seq);
      if (result.final || result.generatedImages?.length) await this.send(message, result.final, result.generatedImages);
    } catch (error) {
      const label = mode === 'admin' ? '管理任务' : '聊天任务';
      console.error(label + (error instanceof Error && error.message === 'timeout' ? '执行超时' : '失败'));
    }
  }

  private async send(target: Saved, content: string, images: Buffer[] = []) {
    const group = target.kind === 'group';
    const segments = content ? [textSegment(content)] : [];
    for (const image of images) segments.push({ type: 'image', data: { file: 'base64://' + image.toString('base64') } });
    const selfId = this.selfId;
    let id: string;
    try {
      const result = await this.deps.request(group ? 'send_group_msg' : 'send_private_msg', {
        [group ? 'group_id' : 'user_id']: Number(target.peer),
        message: segments,
      }) as { message_id?: number | string } | null;
      id = String(result?.message_id ?? '');
      if (!/^-?\d+$/.test(id)) throw new Error('missing message ID');
      if (images.length) console.info(`NapCat 已确认发送 ${images.length} 张图片，消息 ID ${id}`);
    } catch {
      console.error(images.length ? '未取得 QQ 图片消息的发送回执' : '未取得 QQ 消息的发送回执');
      return;
    }
    try {
      this.store.put({
        ...target, id, sender: selfId, nickname: selfId, time: Date.now(),
        self: true, control: false, raw: undefined, segments,
      });
    } catch { console.error('QQ 已发送消息记录失败'); }
  }

  private async deploy(message: Saved) {
    console.info('部署开始，暂停调度');
    try {
      await Promise.all([this.chat.drain(), this.admin.drain()]);
      if (this.stopping) return;
      for (const [step, label] of [
        ['check', '类型检查'], ['test', '测试'], ['build', '构建'],
      ]) {
        try {
          if (this.deps.verify) {
            if (step === 'check') await this.deps.verify();
          } else {
            await runProcess('npm', ['run', step], this.config.root, this.config.deployTimeoutMs);
          }
        } catch {
          console.error('部署失败：' + label);
          await this.send(message, '部署已取消，' + label + '失败或超时。');
          return;
        }
        if (this.stopping) return;
      }
      await this.send(message, '部署验证通过，适配器即将重启。');
      this.deps.restart();
    } finally {
      if (!this.stopping) {
        this.chat.resume();
        this.admin.resume();
      }
    }
  }

  async stop() {
    this.stopping = true;
    this.chat.pause();
    this.admin.pause();
    await Promise.all([this.chat.drain(), this.admin.drain(), this.deploying]);
  }
}
