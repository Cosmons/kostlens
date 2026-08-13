import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
}
interface State {
  failed: boolean;
}

/**
 * Last line of defence around the whole app: without it any render throw
 * unmounts the tree and leaves a permanent white screen with no way out.
 * Class component because React has no hook equivalent for error boundaries.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    // Nothing collects client errors yet; the console is the only breadcrumb
    // a user can hand us when they report the blank screen.
    console.error("Unhandled render error", error, info.componentStack);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="center-page">
        <div className="empty">
          <h3>Something went wrong</h3>
          <p>The dashboard hit an unexpected error. Reloading usually fixes it.</p>
          <button className="btn" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      </div>
    );
  }
}
