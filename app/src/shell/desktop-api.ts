export const EDITOR_CATALOG = [
  {
    id: 'vscode',
    label: 'VS Code',
    kind: 'editor',
    bundleIds: ['com.microsoft.VSCode'],
    appNames: ['Visual Studio Code.app'],
  },
  {
    id: 'cursor',
    label: 'Cursor',
    kind: 'editor',
    bundleIds: ['com.todesktop.230313mzl4w4u92'],
    appNames: ['Cursor.app'],
  },
  {
    id: 'zed',
    label: 'Zed',
    kind: 'editor',
    bundleIds: ['dev.zed.Zed'],
    appNames: ['Zed.app'],
  },
  {
    id: 'webstorm',
    label: 'WebStorm',
    kind: 'editor',
    bundleIds: ['com.jetbrains.WebStorm'],
    appNames: ['WebStorm.app'],
  },
  {
    id: 'intellij',
    label: 'IntelliJ IDEA',
    kind: 'editor',
    bundleIds: ['com.jetbrains.intellij', 'com.jetbrains.intellij.ce'],
    appNames: ['IntelliJ IDEA.app', 'IntelliJ IDEA CE.app'],
  },
  {
    id: 'ghostty',
    label: 'Ghostty',
    kind: 'terminal',
    bundleIds: ['com.mitchellh.ghostty'],
    appNames: ['Ghostty.app'],
  },
  {
    id: 'iterm',
    label: 'iTerm',
    kind: 'terminal',
    bundleIds: ['com.googlecode.iterm2'],
    appNames: ['iTerm.app'],
  },
  {
    id: 'terminal',
    label: 'Terminal',
    kind: 'terminal',
    bundleIds: ['com.apple.Terminal'],
    appNames: ['Terminal.app'],
    systemPaths: ['/System/Applications/Utilities/Terminal.app'],
  },
] as const;

export type EditorAppId = (typeof EDITOR_CATALOG)[number]['id'];

export interface InstalledEditor {
  id: EditorAppId;
  label: string;
  kind: 'editor' | 'terminal';
}

export type ThemeSourceSetting = 'system' | 'light' | 'dark';

export interface WindowStateSnapshot {
  fullScreen: boolean;
  themeSource: ThemeSourceSetting;
  shouldUseDarkColors: boolean;
}

export type DaemonHandshakeState =
  | {
      mode: 'connected';
      rpcUrl: string;
      token: string;
      instanceId: string;
      pid: number;
      port: number;
      version: string;
      canRetire: boolean;
      outdatedNotice: string | null;
    }
  | {
      mode: 'legacy-incompatible';
      instanceId: string;
      pid: number;
      port: number;
      version: string | null;
      guidance: string;
    }
  | {
      mode: 'error';
      message: string;
    };

export interface DesktopBootstrap {
  handshake: DaemonHandshakeState;
  windowState: WindowStateSnapshot;
}

export type OpenWorktreeOutcome =
  | { ok: true; path: string }
  | { ok: false; reason: string; message: string };

export interface EnsemDesktopBridge {
  readonly rpcUrl: string | null;
  readonly token: string | null;
  getBootstrap(): Promise<DesktopBootstrap>;
  retryHandshake(startIfOffline?: boolean): Promise<DaemonHandshakeState>;
  pickFolder(): Promise<string | null>;
  listInstalledEditors(): Promise<InstalledEditor[]>;
  openWorktree(input: {
    projectId: string;
    requirementId?: string;
    appId: EditorAppId;
  }): Promise<OpenWorktreeOutcome>;
  openSessionLink(input: {
    channel: 'codex' | 'claude';
    sessionId: string;
  }): Promise<{ ok: boolean; message?: string }>;
  setPendingInboxCount(count: number): Promise<void>;
  setThemeSource(source: ThemeSourceSetting): Promise<WindowStateSnapshot>;
  onWindowStateChange(listener: (state: WindowStateSnapshot) => void): () => void;
}
