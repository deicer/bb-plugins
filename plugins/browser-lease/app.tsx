// bb-plugin-browser-lease — frontend. Registers one fixed side-panel tab on a
// thread and the same panel as a New Thread panel action, so the hosts editor,
// the live lease status and the Discover reader are reachable without the CLI.
//
// The panel body is lazy: it is a chunk of its own, so loading the plugin does
// not pull the whole UI into the app's startup path.
import "./app.css";
import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";

const LazyBrowserLeasePanel = experimental_lazy(() =>
  import("./src/panel/BrowserLeasePanel.js").then((module) => ({
    default: module.BrowserLeasePanel,
  })),
);

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    id: "browser-lease",
    context: { kind: "thread" },
    availability: "fixed",
    title: "Browser Lease",
    icon: "Zap",
    tooltip: "Browser Lease — hosts, lease status, and log viewer",
    layout: "padded",
    component: LazyBrowserLeasePanel,
  });

  // Same panel before a thread exists: the lease is per-thread, but reading and
  // editing the allowlist is not, so the surface is useful on the New thread
  // screen too without a second left-rail entry.
  app.slots.experimental_newThreadPanelAction({
    id: "browser-lease",
    title: "Browser Lease",
    icon: "Zap",
    layout: "padded",
    component: LazyBrowserLeasePanel,
  });
});
