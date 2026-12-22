/**
 * Error boundaries (Phase 8): one component, three instances — shell,
 * sidebar, transcript. A crash in one region never blanks the others, and
 * every region offers a retry that remounts its children. No animation:
 * the fallback is there or it is not (docs/RESPECTIVE.md).
 */
import { Component, Fragment, type ErrorInfo, type JSX, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  /** Human-readable region name, shown in the fallback. */
  region: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  attempt: number;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Diagnostic event, not a console statement: anything can subscribe
    // (a telemetry hook, a test); nothing crashes harder if none does.
    window.dispatchEvent(
      new CustomEvent('chatglm:client-error', {
        detail: {
          region: this.props.region,
          message: error.message,
          stack: error.stack,
          componentStack: info.componentStack,
        },
      }),
    );
  }

  private retry = (): void => {
    this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));
  };

  render(): JSX.Element {
    if (this.state.error !== null) {
      return (
        <div className="region-error" role="alert">
          <p className="region-error-title">This part of the app hit an error</p>
          <p className="region-error-region">{this.props.region}</p>
          <button type="button" className="btn" onClick={this.retry}>
            Try again
          </button>
        </div>
      );
    }
    // Keyed Fragment: a retry remounts the children fresh.
    return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
  }
}
