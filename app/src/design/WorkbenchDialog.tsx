import { useId, useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';

export function WorkbenchDialog({ title, subtitle, drawer, onClose, children }: {
  title: string;
  subtitle?: string | undefined;
  drawer?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    const trigger = document.activeElement;
    if (!element) return;
    if (typeof element.showModal === 'function') element.showModal();
    else element.setAttribute('open', '');
    heading.current?.focus({ preventScroll: true });
    return () => {
      if (element.open && typeof element.close === 'function') element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={dialog} aria-labelledby={titleId} className={drawer ? 'ensem-overlay ensem-drawer' : 'ensem-overlay'}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => { if (drawer && event.target === event.currentTarget) onClose(); }}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
      }}>
      <header className="ensem-overlay-header">
        <div>
          <h2 ref={heading} id={titleId} tabIndex={-1}>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        <button type="button" className="ensem-btn ensem-btn-ghost ensem-close-control" aria-label="关闭" onClick={onClose}>×</button>
      </header>
      <div className="ensem-overlay-body">{children}</div>
    </dialog>
  );
}
