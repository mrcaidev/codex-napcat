import type { Config } from './config.ts';
import { bindMemory, memoryProfiles } from './memory.ts';
import { replyId, type Message, type Saved } from './messages.ts';
import type { Store } from './store.ts';

const suffix = '…[已截断]';
const clip = (text: string, size: number) => text.length <= size ? text :
  text.slice(0, Math.max(0, size - suffix.length)).replace(/[\uD800-\uDBFF]$/, '') + suffix;

function describe(message: Message, budget: number, prioritizeContent = false) {
  const parts = message.segments.flatMap((part, index) => {
    if (part.type === 'text') return [String(part.data.text ?? '')];
    if (part.type === 'image') return ['[图片，消息段 ' + (index + 1) + ']'];
    if (part.type === 'at') return ['@' + String(part.data.qq ?? '')];
    return [];
  });
  const line = JSON.stringify({
    id: message.id, qq: message.sender, nickname: message.nickname,
    time: new Date(message.time).toISOString(), replyTo: replyId(message) || undefined, parts,
  });
  if (line.length <= budget || !prioritizeContent) return clip(line, budget);
  // Keep a readable excerpt even when the full envelope would consume the budget.
  const source = '[' + message.id + ' ' + message.sender + '] ';
  return clip((source.length < budget / 2 ? source : '') + JSON.stringify(parts), budget);
}

export function chatPrompt(store: Store, config: Config, trigger: Saved, cursor: number, quote?: Message & { seq?: number }) {
  const { rows, count } = store.context(trigger.session, cursor, trigger.seq, config.contextMessages);
  const label = '引用补充 ';
  const ref = replyId(trigger);
  const available = config.contextChars - (ref ? label.length + 1 : 0);
  let triggerLine = describe(trigger, available, Boolean(ref));
  let quoteLine = '';
  if (ref) {
    const quoteText = quote ? describe(quote, available, true) : '未能取得原消息 ' + ref;
    // Give each message room for its content. Short messages yield space to the other.
    const quoteBudget = Math.min(quoteText.length, Math.max(available - triggerLine.length, Math.floor(available / 2)));
    quoteLine = label + (quote ? describe(quote, quoteBudget, true) : clip(quoteText, quoteBudget));
    triggerLine = describe(trigger, available - quoteBudget, true);
  }
  let remaining = config.contextChars - triggerLine.length - (quoteLine ? quoteLine.length + 1 : 0);
  const selected: string[] = [];
  const history: Saved[] = [];
  // Only locally stored, newly eligible user messages contribute to Store.context's count.
  let included = 1 + Number(Boolean(quote?.seq && quote.seq > cursor && !quote.self));
  for (const item of rows.slice(0, -1).reverse()) {
    if (item.id === quote?.id) continue;
    if (remaining <= suffix.length + 1) break;
    const rendered = describe(item, remaining - 1);
    selected.unshift(rendered);
    history.unshift(item);
    included++;
    remaining -= rendered.length + 1;
  }
  const messages = [trigger, ...(quote ? [quote] : []), ...history];
  const memory = bindMemory(config.state, trigger, messages);
  const metadata = JSON.stringify({
    profileUser: memory.user, profiles: memoryProfiles(memory),
    now: new Date().toISOString(), timezone: config.timezone, session: trigger.session,
    type: trigger.kind, trigger: trigger.id, omitted: count - included,
  });
  return {
    prompt: [metadata, ...selected, ...(quoteLine ? [quoteLine] : []), triggerLine].join('\n'),
    messages, memory,
  };
}
