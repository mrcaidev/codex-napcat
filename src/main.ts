import { join } from 'node:path';
import { Adapter } from './adapter.ts';
import { loadConfig } from './config.ts';
import { Store } from './store.ts';
import { NapCat } from './napcat.ts';

process.umask(0o077);
try {
  const config = loadConfig();
  const store = new Store(join(config.state, 'messages.sqlite'));
  const napcat = new NapCat(config, event => adapter.receive(event as Parameters<Adapter['receive']>[0]));
  const adapter = new Adapter(config, store, {
    request: (action, params) => napcat.request(action, params),
    restart: () => { void shutdown(); },
  });
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    try {
      await adapter.stop();
      napcat.stop();
      store.close();
    } catch {
      console.error('关闭适配器失败');
      process.exitCode = 1;
    }
  }
  process.once('SIGTERM', () => { void shutdown(); });
  process.once('SIGINT', () => { void shutdown(); });
  napcat.start();
} catch {
  console.error('启动失败，请检查适配器配置及状态目录权限。');
  process.exitCode = 1;
}
