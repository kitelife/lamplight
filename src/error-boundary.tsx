import { Component, type ErrorInfo, type ReactNode } from "react";
import { diag } from "@/diag";
import styles from "./app.module.css";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Keeps a faulty render from emptying the window. React unmounts the whole
 * tree when an error reaches the root, which is indistinguishable from a
 * crashed web view; this boundary keeps a way back instead.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[lamplight] render failed:", error, info.componentStack);
    diag("crash", { message: error.message, stack: error.stack });
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className={styles.crashPane} role="alert">
        <p className={styles.crashTitle}>界面出现异常</p>
        <p className={styles.crashText}>文档与结果已经保存，重新加载即可继续阅读。</p>
        {error.message && <pre className={styles.crashDetail}>{error.message}</pre>}
        <button type="button" className={styles.crashButton} onClick={() => location.reload()}>
          重新加载
        </button>
      </div>
    );
  }
}
