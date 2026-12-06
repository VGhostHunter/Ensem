import { useEffect, useMemo, useState } from 'react';
import { createSingleFlightRefresh } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';

export function useProjectRead<T>(rpc: DesktopRpcClient | null, projectId: string | undefined, load: () => Promise<T>, requirementId?: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const refresh = useMemo(() => createSingleFlightRefresh(async signal => {
    try {
      const next = await load();
      if (signal.aborted) return;
      setData(next);
      setError('');
    } catch (failure) {
      if (!signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    }
  }), [load]);
  useEffect(() => {
    if (!rpc || !projectId) return;
    const off = rpc.onNotification((method, params) => {
      if (params.projectId !== projectId) return;
      if ((method === 'requirement.updated' && (!requirementId || params.id === requirementId)) ||
        ['projects.changed', 'inbox.changed', 'run.updated', 'project.progress'].includes(method)) {
        void refresh.trigger();
      }
    });
    void refresh.trigger();
    return () => { off(); refresh.cancel(); };
  }, [rpc, projectId, requirementId, refresh]);
  return { data, error, refresh: refresh.trigger };
}
