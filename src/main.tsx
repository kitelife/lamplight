import "./polyfills";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/registry/foundation.css";
import "./style.css";
import "./prism-theme.css";
import "./theme-flavors.css";
import App from "./app";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
