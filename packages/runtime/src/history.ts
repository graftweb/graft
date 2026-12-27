// /__graft/history.js: the history shim as a classic script, inserted first in the head of a bindable app's documents
// (data-mode="mpa" for a multi-page site).
import { installHistoryShim } from "@graftweb/protocol/history-shim";

installHistoryShim(window, { mode: document.currentScript?.dataset.mode === "mpa" ? "mpa" : "spa" });
