import "./polyfills";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/registry/foundation.css";
import "./style.css";
import "./prism-theme.css";
import "./theme-flavors.css";
import App from "./app";
import { ErrorBoundary } from "./error-boundary";
import { installCrashRecovery } from "./crash-recovery";

installCrashRecovery();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
