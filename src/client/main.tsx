import { clientLink } from "@/client/install";
import React from "react";
import ReactDOM from "react-dom/client";
import { ClientApp } from "@/client/client-app";
import { watchMacPresence, type MacShellTarget } from "@/client/macShell";
import "@/styles/app.css";

// Before the socket opens: the shell's first word goes with it.
watchMacPresence(window as unknown as MacShellTarget, clientLink);
clientLink.start();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ClientApp link={clientLink} />
  </React.StrictMode>,
);
