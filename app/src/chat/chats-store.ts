import { useCallback, useEffect, useMemo, useState } from 'react';
import { createSingleFlightRefresh } from '@ensem/shared';
import type { ChatThread } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';

export interface ChatsStoreState {
  chats: ChatThread[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
}

export function useChatsStore(rpc: DesktopRpcClient | null): ChatsStoreState {
  const [chats, setChats] = useState<ChatThread[]>([]);
  const [loading, setLoading] = useState<boolean>(Boolean(rpc));
  const [error, setError] = useState<string | null>(null);

  const refresher = useMemo(() => {
    if (!rpc) return null;
    return createSingleFlightRefresh(async (signal) => {
      try {
        const list = await rpc.call('chats.list', { includeArchived: true });
        if (signal.aborted) return;
        setChats(list);
        setError(null);
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    });
  }, [rpc]);

  useEffect(() => {
    if (!rpc || !refresher) {
      setChats([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const off = rpc.onNotification((method) => {
      if (method === 'chat.updated') {
        void refresher.trigger();
      }
    });
    void refresher.trigger();
    return () => {
      off();
      refresher.cancel();
    };
  }, [rpc, refresher]);

  const reload = useCallback(async () => {
    if (!refresher) return;
    await refresher.trigger();
  }, [refresher]);

  return { chats, loading, error, reload };
}
