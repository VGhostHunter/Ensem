import { useCallback, useEffect, useMemo, useState } from 'react';
import { createSingleFlightRefresh } from '@ensem/shared';
import type { Project } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';

export interface ProjectsStoreState {
  projects: Project[];
  activeProject: Project | null;
  loading: boolean;
  error: string | null;
  activateProject: (projectId: string) => Promise<void>;
  pauseProject: (projectId: string) => Promise<void>;
  reload: () => Promise<void>;
}

export function useProjectsStore(rpc: DesktopRpcClient | null): ProjectsStoreState {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState<boolean>(Boolean(rpc));
  const [error, setError] = useState<string | null>(null);

  const refresher = useMemo(() => {
    if (!rpc) return null;
    return createSingleFlightRefresh(async (signal) => {
      try {
        const list = await rpc.call('projects.list');
        if (signal.aborted) return;
        setProjects(list);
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
      setProjects([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    // Subscribe BEFORE initial snapshot load so mid-flight invalidations set `dirty`.
    const off = rpc.onNotification((method) => {
      if (method === 'projects.changed') {
        void refresher.trigger();
      }
    });
    void refresher.trigger();
    return () => {
      off();
      refresher.cancel();
    };
  }, [rpc, refresher]);

  const activateProject = useCallback(
    async (projectId: string) => {
      if (!rpc || !refresher) return;
      const result = await rpc.call('projects.activate', { projectId });
      if (!result.ok) throw new Error(`未找到项目 ${result.target}。`);
    },
    [rpc, refresher],
  );

  const pauseProject = useCallback(
    async (projectId: string) => {
      if (!rpc || !refresher) return;
      const paused = await rpc.call('project.pause', { projectId });
      if (!paused) throw new Error('项目调度状态已变更，请重试。');
    },
    [rpc, refresher],
  );

  const reload = useCallback(async () => {
    if (!refresher) return;
    await refresher.trigger();
  }, [refresher]);

  const activeProject = useMemo(
    () => projects.find((p) => p.status === 'active') ?? null,
    [projects],
  );

  return {
    projects,
    activeProject,
    loading,
    error,
    activateProject,
    pauseProject,
    reload,
  };
}
