import { app, BrowserWindow, dialog, ipcMain, nativeImage, nativeTheme, shell, Tray } from 'electron';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDataDir } from '@ensem/shared/app-data';
import { DaemonLifecycleCoordinator } from './daemon-bridge.ts';
import {
  buildSessionDeepLink,
  listInstalledEditors,
  openVerifiedDirectoryWithApp,
} from './editors.ts';
import type {
  DesktopBootstrap,
  EditorAppId,
  ThemeSourceSetting,
  WindowStateSnapshot,
} from '../src/shell/desktop-api.ts';

function snapshotWindowState(win: BrowserWindow | null): WindowStateSnapshot {
  const source = nativeTheme.themeSource;
  const themeSource: ThemeSourceSetting =
    source === 'light' || source === 'dark' ? source : 'system';
  return {
    fullScreen: win ? win.isFullScreen() : false,
    themeSource,
    shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
  };
}

function frameInset(width: number) {
  return width >= 1310 ? 26 : width >= 1091 ? 12 : 0;
}

async function startDesktopApp(): Promise<void> {
  nativeTheme.themeSource = 'dark';
  const dataDir = resolveDataDir({
    platform: process.platform, home: homedir(), env: process.env, join, isAbsolute, resolve, exists: existsSync,
  });
  const coordinator = new DaemonLifecycleCoordinator({ dataDir });
  let mainWindow: BrowserWindow | null = null;
  let inboxTray: Tray | null = null;

  const pushWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('ensem:window-state', snapshotWindowState(mainWindow));
  };

  // Run initial Bearer compatibility probe before opening the window so preload
  // has the verified handshake state immediately without blocking I/O.
  const initialHandshake = await coordinator.ensureConnected();

  ipcMain.on('ensem:sync-bootstrap', (event) => {
    const payload: DesktopBootstrap = {
      handshake: coordinator.currentState ?? initialHandshake,
      windowState: snapshotWindowState(mainWindow),
    };
    event.returnValue = payload;
  });

  ipcMain.handle('ensem:get-bootstrap', async (): Promise<DesktopBootstrap> => ({
    handshake: coordinator.currentState ?? (await coordinator.ensureConnected()),
    windowState: snapshotWindowState(mainWindow),
  }));

  ipcMain.handle('ensem:retry-handshake', (_event, startIfOffline: unknown) =>
    coordinator.ensureConnected(startIfOffline !== false));

  ipcMain.handle('ensem:pick-folder', async () => {
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, {
          properties: ['openDirectory', 'createDirectory'],
        })
      : await dialog.showOpenDialog({
          properties: ['openDirectory', 'createDirectory'],
        });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0] ?? null;
  });

  ipcMain.handle('ensem:list-editors', () => listInstalledEditors());

  ipcMain.handle(
    'ensem:open-worktree',
    async (
      _event,
      input: { projectId?: unknown; requirementId?: unknown; appId?: unknown },
    ) => {
      if (typeof input?.projectId !== 'string' || !input.projectId.trim()) {
        return { ok: false, reason: 'invalid_input', message: 'Missing projectId.' };
      }
      if (
        input.requirementId !== undefined &&
        (typeof input.requirementId !== 'string' || !input.requirementId.trim())
      ) {
        return { ok: false, reason: 'invalid_input', message: 'Invalid requirementId.' };
      }
      return openVerifiedDirectoryWithApp({
        appId: input.appId as EditorAppId,
        projectId: input.projectId,
        ...(typeof input.requirementId === 'string' ? { requirementId: input.requirementId } : {}),
        resolveWorktree: (params) => coordinator.callDaemon('worktrees.resolve', params),
        resolveProjectDir: async (projectId) => {
          const proj = await coordinator.callDaemon('projects.get', { projectId });
          return proj ? proj.dir : null;
        },
      });
    },
  );

  ipcMain.handle(
    'ensem:open-session-link',
    async (_event, input: { channel?: unknown; sessionId?: unknown }) => {
      if (
        (input?.channel !== 'codex' && input?.channel !== 'claude') ||
        typeof input.sessionId !== 'string'
      ) {
        return { ok: false, message: 'Invalid channel or sessionId.' };
      }
      try {
        const url = buildSessionDeepLink(input.channel, input.sessionId);
        await shell.openExternal(url);
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  ipcMain.handle('ensem:set-pending-inbox-count', (_event, rawCount: unknown) => {
    const count =
      typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount > 0 ? rawCount : 0;
    app.setBadgeCount(count);
    app.dock?.setBadge(count > 0 ? String(count) : '');
    if (process.platform !== 'darwin') return;
    if (count === 0) {
      inboxTray?.destroy();
      inboxTray = null;
      return;
    }
    if (!inboxTray) {
      const icon = nativeImage.createFromNamedImage('tray', { pointSize: 15 });
      icon.setTemplateImage(true);
      inboxTray = new Tray(icon);
      inboxTray.on('click', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          app.focus({ steal: true });
          mainWindow.show();
        } else {
          void createWindow().catch(console.error);
        }
      });
    }
    inboxTray.setTitle(String(count));
    inboxTray.setToolTip(`Ensem · ${count} 项待处理`);
  });

  ipcMain.handle('ensem:set-theme-source', (_event, source: unknown) => {
    if (source === 'system' || source === 'light' || source === 'dark') {
      nativeTheme.themeSource = source;
    }
    const next = snapshotWindowState(mainWindow);
    pushWindowState();
    return next;
  });

  nativeTheme.on('updated', pushWindowState);

  const createWindow = async () => {
    const here = fileURLToPath(new URL('.', import.meta.url));
    const preloadPath = join(here, 'preload.cjs');
    const width = 1180;
    let inset = frameInset(width);
    mainWindow = new BrowserWindow({
      width,
      height: 780,
      minWidth: 880,
      minHeight: 560,
      titleBarStyle: 'hiddenInset',
      vibrancy: 'sidebar',
      visualEffectState: 'active',
      trafficLightPosition: { x: inset + 18, y: inset + 24 },
      show: process.env.ENSEM_HIDE_WINDOW !== '1',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    mainWindow.on('resize', () => {
      if (process.platform !== 'darwin' || !mainWindow || mainWindow.isFullScreen()) return;
      const next = frameInset(mainWindow.getContentBounds().width);
      if (next === inset) return;
      inset = next;
      mainWindow.setWindowButtonPosition({ x: inset + 18, y: inset + 24 });
    });
    mainWindow.on('enter-full-screen', pushWindowState);
    mainWindow.on('leave-full-screen', pushWindowState);
    mainWindow.on('closed', () => {
      mainWindow = null;
    });
    // Keep the preload and daemon credentials in the app's own renderer.
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-frame-navigate', (event) => event.preventDefault());

    const devServerUrl = process.env.ENSEM_RENDERER_URL;
    if (devServerUrl) {
      const devUrl = new URL(devServerUrl);
      if (devUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(devUrl.hostname)) {
        throw new Error('ENSEM_RENDERER_URL must use a local HTTP address');
      }
      mainWindow.webContents.on('will-redirect', (event) => event.preventDefault());
      await mainWindow.loadURL(devUrl.href);
    } else {
      await mainWindow.loadFile(resolve(here, '../dist/index.html'));
    }
  };

  await createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow();
    }
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

if (process.versions.electron) {
  app.setName('Ensem');
  void app.whenReady().then(startDesktopApp).catch((error: unknown) => {
    dialog.showErrorBox('Ensem 无法启动', error instanceof Error ? error.message : String(error));
    app.exit(1);
  });
}
