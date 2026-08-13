import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

/**
 * Asking for ONE piece of text, inside the product.
 *
 * Sibling of ConfirmDialog and for the same reason: `window.prompt` works, but
 * it shows up wearing the browser's frame with "app.kostlens.com says" on top.
 * In a product that charges a subscription, that dialog is the difference
 * between a finished screen and an improvised one, and it appears exactly when
 * someone is creating something, which is a good moment.
 *
 * Also about the native <dialog>: focus trapping, Escape and top layer come for
 * free. Reimplementing accessibility is how accessibility gets lost.
 *
 * Resolves with `null` when the person backs out, and with the trimmed text
 * when they confirm: the caller never receives an empty string.
 */
export interface PromptRequest {
  title: string;
  body?: string;
  placeholder?: string;
  /** Label of the confirming button. Say what will happen, not "OK". */
  action: string;
  /**
   * Requires the person to type EXACTLY this text to unlock the button.
   *
   * Only for what cannot be undone. The friction is the product here: one
   * wrong click in a list of similar projects deletes the wrong one, and "are
   * you sure?" does not protect against that, because the person clicks "yes"
   * on autopilot having already decided to delete SOMETHING. Typing the name
   * forces them to look at WHICH.
   */
  confirmText?: string;
  /** Red button: for when the action destroys something. */
  danger?: boolean;
  /**
   * Asks for the password, inside the dialog.
   *
   * A dialog renders the text field only when `placeholder` or `confirmText`
   * is set, so passing `secret` ALONE gives a password-only dialog. That is
   * deliberate: for an account that has a password, the password is already
   * both the proof of identity and the deliberate act, and adding a word to
   * type on top of it is friction that buys nothing. The typed word carries
   * the whole weight only for accounts signed in through Google, which have
   * no password at all. One field either way.
   */
  secret?: { placeholder: string; label: string };
}

/** What the person typed. `secret` is only filled when it was asked for. */
export interface PromptAnswer {
  text: string;
  secret: string;
}

export function usePrompt() {
  const [request, setRequest] = useState<PromptRequest | null>(null);
  const resolver = useRef<((value: PromptAnswer | null) => void) | null>(null);

  const prompt = useCallback((req: PromptRequest) => {
    setRequest(req);
    return new Promise<PromptAnswer | null>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const close = useCallback((value: PromptAnswer | null) => {
    setRequest(null);
    resolver.current?.(value);
    resolver.current = null;
  }, []);

  return { prompt, request, close };
}

export function PromptDialog({
  request,
  onClose,
}: {
  request: PromptRequest | null;
  onClose: (value: PromptAnswer | null) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState("");
  const [secret, setSecret] = useState("");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (request && !el.open) {
      // Cleared on OPEN, not on close: clearing at the end would make the
      // field blink empty during the exit animation.
      setValue("");
      setSecret("");
      el.showModal();
    }
    if (!request && el.open) el.close();
  }, [request]);

  if (!request) return null;

  // Exact comparison, with no case folding: the goal is to make someone READ,
  // and accepting "my-project" when the name is "My-Project" already loosens
  // the only effect this guard has.
  const trimmed = value.trim();
  // With no placeholder and no word to type there is no text field: the dialog
  // is only the password. That is how account deletion asks one thing of each
  // kind of account.
  const wantsText = Boolean(request.placeholder || request.confirmText);
  const wordOk = !wantsText || (request.confirmText ? trimmed === request.confirmText : trimmed.length > 0);
  // The password is not trimmed: trailing space can be part of it.
  const unlocked = wordOk && (!request.secret || secret.length > 0);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!unlocked) return;
    onClose({ text: trimmed, secret });
  }

  return (
    <dialog
      ref={ref}
      className="confirm"
      onCancel={(e) => {
        e.preventDefault();
        onClose(null);
      }}
      aria-labelledby="prompt-title"
    >
      <form onSubmit={submit}>
        <h3 id="prompt-title">{request.title}</h3>
        {request.body && <p>{request.body}</p>}
        {/* The word to type leaves the sentence and gets its own line.

            It used to be embedded at the end of the paragraph ("...Type
            my-project to confirm."), at the same weight as everything else:
            someone reading fast does not separate the explanation from the
            text to copy, types "my project" or another project's name, and
            concludes the button is broken.

            Deliberately NOT selectable (`user-select: none` in the CSS) and
            with no copy button. The guard exists to force someone to READ
            which project is being deleted; a copy-paste would turn it into an
            "are you sure?" with extra steps. The friction is the typing, not
            the finding out. */}
        {request.confirmText && (
          <p className="confirm-type">
            Type <b>{request.confirmText}</b> to confirm
          </p>
        )}
        {wantsText && (
          <input
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={request.placeholder}
            aria-label={request.title}
          />
        )}
        {request.secret && (
          /* `autoComplete` stays, and removing it would be worse on two counts.
             Chrome, Safari and Firefox IGNORE `autocomplete="off"` on password
             fields on purpose, because sites abused it, so the promise is not
             kept anyway. And whoever uses a password manager, which is exactly
             who has a strong password, would have to leave the screen to go
             look it up. */
          <input
            autoFocus
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder={request.secret.placeholder}
            aria-label={request.secret.label}
            autoComplete="current-password"
          />
        )}
        <div className="confirm-actions">
          <button type="button" className="btn ghost" onClick={() => onClose(null)}>
            Cancel
          </button>
          <button className={request.danger ? "btn danger-btn" : "btn"} disabled={!unlocked}>
            {request.action}
          </button>
        </div>
      </form>
    </dialog>
  );
}
