import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
// Legacy base layers first, then the app (whose components pull in their own CSS),
// then the Indigo Noir v4 layers so the signed-off design always wins on equal specificity.
import './design/tokens.css';
import './design/workbench.css';
import { AppShell } from './shell/AppShell.tsx';
import './design/noir.css';
import './shell/workbench-layout.css';
import './board/project-overview.css';
import './board/requirement-detail.css';
import './chat/chat-workbench.css';
import './design/controls.css';
import type {
  DaemonHandshakeState,
  ThemeSourceSetting,
  EnsemDesktopBridge,
  WindowStateSnapshot,
} from './shell/desktop-api.ts';

declare global {
  interface Window {
    ensemDesktop?: EnsemDesktopBridge;
  }
}

function applyDocumentWindowState(state: WindowStateSnapshot): void {
  document.documentElement.dataset.fullscreen = state.fullScreen ? 'true' : 'false';
  document.documentElement.dataset.theme = state.themeSource === 'system'
    ? state.shouldUseDarkColors ? 'dark' : 'light'
    : state.themeSource;
}

function DesktopRoot() {
  const bridge = window.ensemDesktop;
  const [handshake, setHandshake] = useState<DaemonHandshakeState | null>(null);
  const [themeSource, setThemeSource] = useState<ThemeSourceSetting>('system');

  useEffect(() => {
    if (!bridge) {
      setHandshake({
        mode: 'error',
        message: '未检测到 Electron preload 桥接环境。',
      });
      return;
    }
    let disposed = false;
    let receivedWindowUpdate = false;
    const off = bridge.onWindowStateChange((ws) => {
      receivedWindowUpdate = true;
      applyDocumentWindowState(ws);
      setThemeSource(ws.themeSource);
    });
    void bridge.getBootstrap()
      .then((boot) => {
        if (disposed) return;
        if (!receivedWindowUpdate) {
          applyDocumentWindowState(boot.windowState);
          setThemeSource(boot.windowState.themeSource);
        }
        setHandshake(boot.handshake);
      })
      .catch(() => {
        if (!disposed) setHandshake({ mode: 'error', message: '无法读取桌面连接状态。' });
      });
    return () => {
      disposed = true;
      off();
    };
  }, [bridge]);

  const handleRetry = useCallback((startIfOffline?: boolean) => {
    if (!bridge) return;
    void bridge.retryHandshake(startIfOffline)
      .then(setHandshake)
      .catch(() => setHandshake({ mode: 'error', message: '无法重新检测后台。' }));
  }, [bridge]);

  if (!handshake) return null;

  return (
    <AppShell
      handshake={handshake}
      {...(bridge ? { desktopBridge: bridge } : {})}
      initialThemeSource={themeSource}
      onRetryHandshake={handleRetry}
    />
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <DesktopRoot />
    </StrictMode>,
  );
}
