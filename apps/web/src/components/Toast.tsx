import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

/**
 * Toasts, for the one thing the dashboard was silent about: saving.
 *
 * Settings had no success feedback at all. You set an alert email, hit
 * save, and nothing happened on screen. The alert webhook is write-only,
 * so not even the data changes visibly. A user who cannot tell whether it
 * worked clicks again, then stops trusting the product.
 *
 * A banner at the top of the page would not fix it: these forms sit at the
 * bottom, and the confirmation would appear off-screen. A toast shows up
 * where the eye already is.
 *
 * Deliberately small: no queue library, no positioning engine. Errors stay
 * put until dismissed (you must be able to read what broke), successes
 * leave on their own.
 */

export type ToastKind = "success" | "error";
interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
}

interface ToastApi {
  success: (message: string) => void;
  error: (message: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error("useToast must be used inside <ToastProvider>");
  return api;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const push = useCallback(
    (kind: ToastKind, message: string) => {
      const id = nextId.current++;
      setToasts((prev) => [...prev, { id, kind, message }]);
      // Errors wait for the reader; successes are just reassurance.
      if (kind === "success") {
        setTimeout(() => dismiss(id), 3600);
      }
    },
    [dismiss],
  );

  const api = useMemo<ToastApi>(
    () => ({
      success: (message: string) => push("success", message),
      error: (message: string) => push("error", message),
    }),
    [push],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      {/* polite: a save confirmation must not interrupt what is being read. */}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div className={`toast ${t.kind}`} key={t.id}>
            <span>{t.message}</span>
            <button type="button" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
