import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { languageReady } from "./i18n";
import "./index.css";

void languageReady.then(() =>
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  ),
);
