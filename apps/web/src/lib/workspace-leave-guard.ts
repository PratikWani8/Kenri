export interface LeaveTarget {
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => void;
  location: { href: string; origin: string; pathname: string; search: string; hash: string };
  history: {
    state: unknown;
    pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
    back: () => void;
  };
  assignLocation?: (href: string) => void;
}

export interface LeaveController {
  requestLeave: (options: { isBusy: boolean; isDirty: boolean; action: () => void }) => "blocked" | "immediate" | "confirm";
  cancel: () => void;
  invalidate: () => void;
  confirm: (isBusy: boolean) => boolean;
  hasPending: () => boolean;
}

/**
 * Coordinates deferred editor departure confirmation so a pending discard action:
 * - is bound strictly to the departure that opened the prompt,
 * - cannot fire while an async operation (`busy`) is in progress, and
 * - is invalidated immediately if a save/operation begins before confirmation.
 */
export function createLeaveController(): LeaveController {
  let pending: (() => void) | null = null;
  let version = 0;

  return {
    requestLeave({ isBusy, isDirty, action }) {
      if (isBusy) return "blocked";
      if (!isDirty) {
        pending = null;
        version += 1;
        action();
        return "immediate";
      }
      pending = action;
      version += 1;
      return "confirm";
    },
    cancel() {
      pending = null;
      version += 1;
    },
    invalidate() {
      pending = null;
      version += 1;
    },
    confirm(isBusy) {
      if (isBusy || !pending) return false;
      const expectedVersion = version;
      const action = pending;
      pending = null;
      version += 1;
      if (version === expectedVersion + 1) {
        action();
      }
      return true;
    },
    hasPending() {
      return pending !== null;
    },
  };
}

/** Attach a `beforeunload` warning while `isDirty` is true and return its cleanup callback. */
export function attachBeforeUnloadGuard(
  target: Pick<LeaveTarget, "addEventListener" | "removeEventListener">,
  isDirty: boolean,
): () => void {
  if (!isDirty) return () => {};
  const handleBeforeUnload: EventListener = (event) => {
    event.preventDefault();
    (event as BeforeUnloadEvent).returnValue = "";
  };
  target.addEventListener("beforeunload", handleBeforeUnload);
  return () => target.removeEventListener("beforeunload", handleBeforeUnload);
}

/**
 * Guard tab close/reload (`beforeunload`), same-origin client-side link clicks,
 * and browser Back/Forward (`popstate`) while unsaved edits are present.
 */
export function attachNavigationGuards(
  target: LeaveTarget,
  isDirty: boolean,
  onRequestLeave: (proceed: () => void) => void,
): () => void {
  if (!isDirty) return () => {};

  const detachBeforeUnload = attachBeforeUnloadGuard(target, true);
  let allowNextPop = false;
  const guardMarker = { __kenriUnsavedGuard: true };
  target.history.pushState(guardMarker, "", target.location.href);

  const handleLinkClick: EventListener = (rawEvent) => {
    const event = rawEvent as MouseEvent;
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const rawTarget = event.target as { closest?: (selector: string) => Element | null } | null;
    const anchor = rawTarget?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    if (anchor.target && anchor.target !== "_self") return;
    if (anchor.hasAttribute?.("download")) return;
    const rawHref = anchor.getAttribute?.("href") ?? anchor.href;
    if (!rawHref || rawHref.startsWith("#")) return;

    let resolved: URL;
    try {
      resolved = new URL(rawHref, target.location.href);
    } catch {
      return;
    }
    if (resolved.origin !== target.location.origin) return;
    if (
      resolved.pathname === target.location.pathname &&
      resolved.search === target.location.search &&
      resolved.hash !== target.location.hash
    ) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const navigate = target.assignLocation ?? ((href: string) => { target.location.href = href; });
    onRequestLeave(() => navigate(resolved.href));
  };

  const handlePopState: EventListener = () => {
    if (allowNextPop) {
      allowNextPop = false;
      return;
    }
    // Keep the user on the current URL until they confirm discarding edits.
    target.history.pushState(guardMarker, "", target.location.href);
    onRequestLeave(() => {
      allowNextPop = true;
      target.history.back();
    });
  };

  target.addEventListener("click", handleLinkClick, true);
  target.addEventListener("popstate", handlePopState);

  return () => {
    detachBeforeUnload();
    target.removeEventListener("click", handleLinkClick, true);
    target.removeEventListener("popstate", handlePopState);
  };
}
