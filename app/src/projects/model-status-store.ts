import { useEffect, useMemo, useState } from 'react';
import { createSingleFlightRefresh } from '@ensem/shared';
import type { RpcResult } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';

export function useModelStatus(rpc: DesktopRpcClient | null) {
  const [models, setModels] = useState<RpcResult<'models.status'>>([]);
  const [now, setNow] = useState(Date.now);
  const refresh = useMemo(() => createSingleFlightRefresh(async signal => {
    if (!rpc) return;
    try {
      const entries = await rpc.call('models.status');
      if (!signal.aborted && Array.isArray(entries)) setModels(entries);
    } catch {
      // An interrupted read leaves the previous availability visible until the next refresh.
    }
  }), [rpc]);
  useEffect(() => {
    if (!rpc) return;
    void refresh.trigger();
    const statusTimer = setInterval(() => void refresh.trigger(), 15_000);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => { refresh.cancel(); clearInterval(statusTimer); clearInterval(clock); };
  }, [rpc, refresh]);
  return { models, now, reloadModels: refresh.trigger };
}
