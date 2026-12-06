import { contextBridge, ipcRenderer } from 'electron';
import type {
  DaemonHandshakeState,
  DesktopBootstrap,
  EditorAppId,
  InstalledEditor,
  OpenWorktreeOutcome,
  ThemeSourceSetting,
  EnsemDesktopBridge,
  WindowStateSnapshot,
} from '../src/shell/desktop-api.ts';

const initial = ipcRenderer.sendSync('ensem:sync-bootstrap') as DesktopBootstrap | null;

const bridge: EnsemDesktopBridge = {
  rpcUrl: initial?.handshake.mode === 'connected' ? initial.handshake.rpcUrl : null,
  token: initial?.handshake.mode === 'connected' ? initial.handshake.token : null,

  getBootstrap(): Promise<DesktopBootstrap> {
    return ipcRenderer.invoke('ensem:get-bootstrap') as Promise<DesktopBootstrap>;
  },

  retryHandshake(startIfOffline?: boolean): Promise<DaemonHandshakeState> {
    return ipcRenderer.invoke('ensem:retry-handshake', startIfOffline) as Promise<DaemonHandshakeState>;
  },

  pickFolder(): Promise<string | null> {
    return ipcRenderer.invoke('ensem:pick-folder') as Promise<string | null>;
  },

  listInstalledEditors(): Promise<InstalledEditor[]> {
    return ipcRenderer.invoke('ensem:list-editors') as Promise<InstalledEditor[]>;
  },

  openWorktree(input: {
    projectId: string;
    requirementId?: string;
    appId: EditorAppId;
  }): Promise<OpenWorktreeOutcome> {
    return ipcRenderer.invoke('ensem:open-worktree', input) as Promise<OpenWorktreeOutcome>;
  },

  openSessionLink(input: {
    channel: 'codex' | 'claude';
    sessionId: string;
  }): Promise<{ ok: boolean; message?: string }> {
    return ipcRenderer.invoke('ensem:open-session-link', input) as Promise<{
      ok: boolean;
      message?: string;
    }>;
  },

  setPendingInboxCount(count: number): Promise<void> {
    return ipcRenderer.invoke('ensem:set-pending-inbox-count', count) as Promise<void>;
  },

  setThemeSource(source: ThemeSourceSetting): Promise<WindowStateSnapshot> {
    return ipcRenderer.invoke('ensem:set-theme-source', source) as Promise<WindowStateSnapshot>;
  },

  onWindowStateChange(listener: (state: WindowStateSnapshot) => void): () => void {
    const handler = (_event: unknown, state: WindowStateSnapshot) => {
      listener(state);
    };
    ipcRenderer.on('ensem:window-state', handler);
    return () => {
      ipcRenderer.removeListener('ensem:window-state', handler);
    };
  },
};

contextBridge.exposeInMainWorld('ensemDesktop', bridge);
