import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Confirmation of a destructive action, inside the product.
 *
 * Replaces `window.confirm`, which works but shows up wearing the browser's
 * frame with "app.kostlens.com says" on top, at the exact moment someone is
 * deciding whether they trust the product to delete a key. Small detail,
 * expensive place.
 *
 * Built on the native <dialog> on purpose: it already brings focus trapping,
 * closing on Escape and the top layer. A <div> with position:fixed would have
 * to reimplement all three, and reimplementing accessibility is how
 * accessibility gets lost.
 */
export interface ConfirmRequest {
  title: string;
  body?: string;
  /** Label of the confirming button. Say what will happen, not "OK". */
  action: string;
}

export function useConfirm() {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const confirm = useCallback((req: ConfirmRequest) => {
    setRequest(req);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const close = useCallback((ok: boolean) => {
    setRequest(null);
    resolver.current?.(ok);
    resolver.current = null;
  }, []);

  return { confirm, request, close };
}

export function ConfirmDialog({
  request,
  onClose,
}: {
  request: ConfirmRequest | null;
  onClose: (ok: boolean) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (request && !el.open) el.showModal();
    if (!request && el.open) el.close();
  }, [request]);

  if (!request) return null;

  return (
    <dialog
      ref={ref}
      className="confirm"
      // Escape and the browser's close button both fire `cancel`: treating it
      // as "no" is the only safe default on a destructive action.
      onCancel={(e) => {
        e.preventDefault();
        onClose(false);
      }}
      aria-labelledby="confirm-title"
    >
      <h3 id="confirm-title">{request.title}</h3>
      {request.body && <p>{request.body}</p>}
      <div className="confirm-actions">
        <button className="btn ghost" onClick={() => onClose(false)} autoFocus>
          Cancel
        </button>
        <button className="btn danger-btn" onClick={() => onClose(true)}>
          {request.action}
        </button>
      </div>
    </dialog>
  );
}
