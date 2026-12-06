import { useEffect } from 'react';

/** `<details>` elements that behave as popover menus rather than disclosure sections. */
export const POPOVER_SELECTOR = '.project-menu, .workspace-switch, .appearance, .ensem-chat-members';

function openPopovers(root: Document): HTMLDetailsElement[] {
  return [...root.querySelectorAll<HTMLDetailsElement>(`:is(${POPOVER_SELECTOR})[open]`)];
}

/**
 * Native `<details>` menus stay open until their summary is clicked again. Close them like
 * real menus: on a pointer press outside, on Escape, and after choosing an action inside.
 */
export function useDismissablePopovers(root: Document | undefined = typeof document === 'undefined' ? undefined : document): void {
  useEffect(() => {
    if (!root) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      for (const menu of openPopovers(root)) if (!target || !menu.contains(target)) menu.open = false;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const open = openPopovers(root);
      if (!open.length) return;
      for (const menu of open) menu.open = false;
      open[0]?.querySelector('summary')?.focus();
    };
    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const action = target?.closest('button');
      const menu = action?.closest<HTMLDetailsElement>(POPOVER_SELECTOR);
      if (action && menu?.open && !action.closest('summary')) menu.open = false;
    };
    root.addEventListener('pointerdown', onPointerDown, true);
    root.addEventListener('keydown', onKeyDown);
    root.addEventListener('click', onClick);
    return () => {
      root.removeEventListener('pointerdown', onPointerDown, true);
      root.removeEventListener('keydown', onKeyDown);
      root.removeEventListener('click', onClick);
    };
  }, [root]);
}
