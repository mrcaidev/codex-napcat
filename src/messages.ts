export type Segment = { type: string; data: Record<string, unknown> };
export type Message = {
  id: string; session: string; kind: 'private' | 'group'; peer: string; sender: string;
  nickname: string; time: number; self: boolean; control?: boolean; raw?: unknown; segments: Segment[];
};
export type Saved = Message & { seq: number };

export const qq = (value: unknown) => /^\d+$/.test(String(value)) ? String(value) : '';
const messageId = (value: unknown) => /^-?\d+$/.test(String(value)) ? String(value) : '';
const unescapeCQ = (s: string) => s.replaceAll('&#91;', '[').replaceAll('&#93;', ']')
  .replaceAll('&#44;', ',').replaceAll('&amp;', '&');

export function parseSegments(value: unknown): Segment[] {
  if (Array.isArray(value)) {
    return value.filter(x => x && typeof x.type === 'string' && x.data && typeof x.data === 'object');
  }
  if (typeof value !== 'string') return [];
  const segments: Segment[] = [];
  let cursor = 0;
  for (const match of value.matchAll(/\[CQ:([\w-]+)((?:,[^\]]*)?)\]/g)) {
    if (match.index > cursor) segments.push(textSegment(unescapeCQ(value.slice(cursor, match.index))));
    const data: Segment['data'] = {};
    for (const param of match[2].split(',').slice(1)) {
      const separator = param.indexOf('=');
      if (separator > 0) Object.defineProperty(data, param.slice(0, separator), {
        value: unescapeCQ(param.slice(separator + 1)), enumerable: true, configurable: true,
      });
    }
    segments.push({ type: match[1], data });
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length) segments.push(textSegment(unescapeCQ(value.slice(cursor))));
  return segments;
}

export const textSegment = (text: string): Segment => ({ type: 'text', data: { text } });
export const plainText = (message: Message) => message.segments
  .filter(part => part.type === 'text').map(part => String(part.data.text ?? '')).join('').trim();
export const replyId = (message: Message) => messageId(message.segments
  .find(part => part.type === 'reply')?.data.id);
export const mentions = (message: Message, id: string) => message.segments
  .some(part => part.type === 'at' && qq(part.data.qq) === id);

type Event = {
  post_type?: string; message_type?: 'group' | 'private'; self_id?: unknown; user_id?: unknown;
  target_id?: unknown; group_id?: unknown; message_id?: unknown; message?: unknown;
  raw_message?: unknown; time?: unknown; sender?: { user_id?: unknown; nickname?: unknown; card?: unknown };
};

export function fromEvent(event: Event): { message: Message; selfId: string } | undefined {
  if (!['message', 'message_sent'].includes(event.post_type ?? '')) return;
  const kind = event.message_type;
  if (kind !== 'private' && kind !== 'group') return;
  const selfId = qq(event.self_id);
  const sender = qq(event.user_id);
  const self = sender === selfId || event.post_type === 'message_sent';
  const peer = kind === 'group' ? qq(event.group_id) : self ? qq(event.target_id) : sender;
  const id = messageId(event.message_id);
  if (!selfId || !sender || !peer || !id) return;
  const time = Number(event.time) * 1000;
  return {
    selfId,
    message: {
      id, session: kind + ':' + peer, kind, peer, sender: self ? selfId : sender,
      nickname: String(event.sender?.card || event.sender?.nickname || sender),
      time: Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? time : Date.now(),
      self, raw: event.message ?? event.raw_message, segments: parseSegments(event.message ?? event.raw_message),
    },
  };
}
