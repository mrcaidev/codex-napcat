import { randomUUID } from 'node:crypto';
import type { Config } from './config.ts';

export class NapCat {
  private ws?: WebSocket;
  private reconnect?: ReturnType<typeof setTimeout>;
  private connecting?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private pending = new Map<string, {
    finish: (error?: Error, data?: unknown) => void;
  }>();

  private config: Pick<Config, 'ws' | 'reconnectMs' | 'requestTimeoutMs'>;
  private onEvent: (event: unknown) => void;
  private token?: string;

  constructor(config: NapCat['config'], onEvent: (event: unknown) => void, token = process.env.NAPCAT_TOKEN) {
    this.config = config;
    this.onEvent = onEvent;
    this.token = token;
  }

  start() {
    if (this.stopped || this.ws) return;
    const url = new URL(this.config.ws);
    const socket = new WebSocket(url, this.token ? {
      headers: { Authorization: 'Bearer ' + this.token },
    } : undefined);
    this.ws = socket;
    this.connecting = setTimeout(() => socket.close(), this.config.requestTimeoutMs);
    socket.addEventListener('open', () => {
      clearTimeout(this.connecting);
      console.info('NapCat 已连接');
    });
    socket.addEventListener('message', ({ data }) => {
      try {
        if (typeof data !== 'string') return;
        const event = JSON.parse(data);
        if (!event || typeof event !== 'object') return;
        if (typeof event.echo === 'string' && this.pending.has(event.echo)) {
          this.pending.get(event.echo)?.finish(
            event.status === 'ok' && event.retcode === 0 ? undefined : new Error('NapCat rejected action'),
            event.data,
          );
        } else if ('post_type' in event) this.onEvent(event);
      } catch { console.error('NapCat 事件处理失败'); }
    });
    socket.addEventListener('error', () => console.error('NapCat WebSocket 连接错误'));
    socket.addEventListener('close', () => {
      clearTimeout(this.connecting);
      if (this.ws !== socket) return;
      this.ws = undefined;
      for (const request of this.pending.values()) request.finish(new Error('NapCat disconnected'));
      if (!this.stopped) {
        console.warn('NapCat 已断开，等待重连');
        this.reconnect = setTimeout(() => this.start(), this.config.reconnectMs);
      }
    });
  }

  request(action: string, params: object): Promise<unknown> {
    const socket = this.ws;
    if (socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('NapCat not connected'));
    return new Promise((resolve, reject) => {
      const echo = randomUUID();
      const finish = (error?: Error, data?: unknown) => {
        clearTimeout(timer);
        this.pending.delete(echo);
        if (error) reject(error);
        else resolve(data);
      };
      const timer = setTimeout(() => finish(new Error('NapCat request timed out')), this.config.requestTimeoutMs);
      this.pending.set(echo, { finish });
      try { socket.send(JSON.stringify({ action, params, echo })); }
      catch { finish(new Error('NapCat send failed')); }
    });
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnect);
    clearTimeout(this.connecting);
    for (const request of this.pending.values()) request.finish(new Error('NapCat stopped'));
    this.ws?.close();
  }
}
