import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChatMessageSchema, createSingleFlightRefresh } from '@ensem/shared';
import type { ReactNode } from 'react';
import type { ChatMessage } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { ModelAvatar, modelLabel } from '../ui/model-badge.tsx';
import { Icon } from '../ui/Icon.tsx';

export function ChatHistory({ rpc, threadId, children }: { rpc: DesktopRpcClient; threadId: string; children?: ReactNode }) {
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  useLayoutEffect(() => {
    if (followLatest.current && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [messages, children]);

  useEffect(() => {
    const bySequence = new Map<number, ChatMessage>();
    let contiguousSeq = 0;
    let initial = true;
    const merge = (incoming: readonly ChatMessage[]) => {
      for (const message of incoming) bySequence.set(message.seq, message);
      while (bySequence.has(contiguousSeq + 1)) contiguousSeq++;
      setMessages([...bySequence.values()].sort((a, b) => a.seq - b.seq));
    };
    const refresh = createSingleFlightRefresh(async (signal) => {
      try {
        const params = initial ? { threadId } : { threadId, afterSeq: contiguousSeq };
        const snapshot = await rpc.call('chats.get', params);
        if (signal.aborted) return;
        if (!snapshot) throw new Error('群聊已不可用。');
        initial = false;
        merge(snapshot.messages);
        setError(null);
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
      }
    });

    const off = rpc.onNotification((method, params) => {
      if (method !== 'message.added' || params.threadId !== threadId) return;
      const event = ChatMessageSchema.safeParse(params.message);
      if (!event.success) return;
      if (bySequence.has(event.data.seq)) {
        if (event.data.seq > contiguousSeq) void refresh.trigger();
        return;
      }
      merge([event.data]);
      if (initial || event.data.seq > contiguousSeq) void refresh.trigger();
    });
    setMessages(null);
    setError(null);
    void refresh.trigger();
    return () => {
      off();
      refresh.cancel();
    };
  }, [rpc, threadId]);

  const timeOf = (value: number | string) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  };
  const dayOf = (value: number | string) => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const today = new Date();
    return date.toDateString() === today.toDateString() ? '今天'
      : date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  };
  let lastDay = '';
  return (
    <div className="msgs" ref={viewport} onScroll={event => {
      const element = event.currentTarget;
      followLatest.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
    }}>
      {error ? <p className="hint" role="status">{error}</p> : null}
      {!messages?.length ? (
        !error && <p className="hint">{messages ? '暂无群聊消息，先抛个话题吧。' : '正在读取群聊消息…'}</p>
      ) : (
        <ol className="message-list" aria-label="群聊消息">
          {messages.map((message) => {
            const day = dayOf(message.createdAt);
            const separator = day && day !== lastDay ? day : null;
            if (separator) lastDay = day;
            const approval = message.sender !== 'user' && /^赞成（(?:设计稿 v\d+|实施计划)）$/.test(message.text);
            return (
              <Fragment key={message.seq}>
                {separator ? <li className="daysep row" aria-hidden="true">{separator} · {timeOf(message.createdAt)}</li> : null}
                {message.sender === 'user' ? (
                  <li className="mine">
                    <time>{timeOf(message.createdAt)} · 你</time><div className="bub">{message.text}</div>
                  </li>
                ) : approval ? (
                  <li className="evt row ensem-chat-approval">
                    <Icon name="checkc" className="mint" size={15} />
                    <span title={message.sender}>{modelLabel(message.sender)} <span>{message.text}</span></span>
                    <time>{timeOf(message.createdAt)}</time>
                  </li>
                ) : (
                  <li className="msg">
                    <ModelAvatar modelId={message.sender} size={30} label={`${message.sender} 头像`} />
                    <div>
                      <div className="mh row">
                        <b title={message.sender}>{modelLabel(message.sender)}</b>
                        {message.roleTag ? <span className={'role ' + (message.roleTag === 'main' ? 'lead' : 'crit')}>{message.roleTag === 'main' ? '主 Agent' : '挑刺'}</span> : null}
                        <time>{timeOf(message.createdAt)}</time>
                      </div>
                      <div className="tx">{message.text}</div>
                    </div>
                  </li>
                )}
              </Fragment>
            );
          })}
        </ol>
      )}
      {children}
    </div>
  );
}
