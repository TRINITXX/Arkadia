import { clientLink } from "@/client/install";
import React from "react";
import ReactDOM from "react-dom/client";
import { ClientApp } from "@/client/client-app";
import { invoke } from "@tauri-apps/api/core";
import { watchMacChrome } from "@/client/macChrome";
import { watchMacPresence, type MacShellTarget } from "@/client/macShell";
import { installMacVoice } from "@/client/macVoice";
import "@/styles/app.css";

// Before the socket opens: the shell's first word goes with it.
watchMacPresence(window as unknown as MacShellTarget, clientLink);
// The Chrome of Claude's profiles on the Mac, told to pc1 (`macChrome.ts`).
watchMacChrome(window as unknown as MacShellTarget, clientLink, invoke);
clientLink.start();
// Before anything dictates: in the shell, the Mac's microphone.
installMacVoice(window as unknown as MacShellTarget);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ClientApp link={clientLink} />
  </React.StrictMode>,
);
