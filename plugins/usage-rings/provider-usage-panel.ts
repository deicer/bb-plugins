import { contract } from "./contract.ts";
import { groupWindows, type UsageWindow } from "./limits.ts";

type PanelInput = ReturnType<typeof contract.panelStatusLine.input.parse>;
type PanelResult = ReturnType<typeof contract.panelStatusLine.output.parse>;

const panelSelector = '[data-testid="plugin-sidebar-footer-disclosure-bb--provider-usage-usage"]';
const selectedMachineKey = "bb.bb--provider-usage.selected-machine.v1";

function formatCountdown(resetAt: number) {
  const minutes = Math.ceil((resetAt - Date.now()) / 60_000);
  if (!Number.isFinite(minutes)) return "—";
  if (minutes <= 0) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days) return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

function statusLineWindow(doc: Document, window: UsageWindow) {
  const row = doc.createElement("div");
  row.className = "usage-rings-status-line-row";
  const resetAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  const used = Math.round(window.usedPercent);
  row.title = `${window.label} · ${used}% израсходовано · ${Number.isFinite(resetAt) ? new Date(resetAt).toLocaleString() : "Время сброса не указано"}`;
  row.dataset.tone = used >= 95 ? "critical" : used >= 80 ? "warning" : "normal";

  const period = doc.createElement("span");
  period.textContent = window.label.replace(/^Five-hour limit$/i, "5h").replace(/^Weekly limit$/i, "7d").replace(/^Daily limit$/i, "1d");
  const track = doc.createElement("span");
  track.className = "usage-rings-status-line-track";
  track.setAttribute("aria-hidden", "true");
  const fill = doc.createElement("span");
  fill.style.width = `${Math.max(2, Math.min(100, window.usedPercent))}%`;
  track.append(fill);

  const percent = doc.createElement("span");
  percent.textContent = `${used}%`;
  const countdown = doc.createElement("span");
  countdown.textContent = formatCountdown(resetAt);
  row.append(period, track, percent, countdown);
  return row;
}

function snapshotContent(doc: Document, pluginId: string, result: NonNullable<PanelResult>) {
  const content = doc.createElement("div");
  content.dataset.bbPluginRoot = "";
  content.dataset.bbPlugin = pluginId;
  content.dataset.usageRingsStatusLine = "";
  const text = (tag: "p" | "strong", value: string) => {
    const node = doc.createElement(tag);
    node.textContent = value;
    return node;
  };
  if (result.refreshError) {
    const error = text("p", result.refreshError);
    error.setAttribute("role", "status");
    content.append(error);
  }
  if (result.usage.status !== "ok") return content;
  const { statusLineObservedAt, windows, accountEmail, planLabel } = result.usage;
  if (windows.length === 0) {
    const identity = [accountEmail, planLabel].filter(Boolean).join(" · ");
    if (identity) content.append(text("strong", identity));
    content.append(text(
      "p",
      planLabel
        ? `Тариф ${planLabel} не отдаёт процентные 5-часовые и недельные лимиты.`
        : "Провайдер не сообщил 5-часовой или недельный лимит.",
    ));
  } else {
    for (const group of groupWindows(windows)) {
      if (group.name) content.append(text("strong", group.name));
      for (const window of group.windows) {
        content.append(statusLineWindow(doc, window));
      }
    }
  }
  if (statusLineObservedAt) {
    const observed = new Date(statusLineObservedAt);
    const stamp = text("p", `statusLine · ${observed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
    stamp.title = `Снимок statusLine · ${observed.toLocaleString()}`;
    content.append(stamp);
  }
  return content;
}

async function requestSnapshot(pluginId: string, input: PanelInput, signal: AbortSignal): Promise<PanelResult> {
  const response = await fetch(`/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/panelStatusLine`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  if (!response.ok) return null;
  return contract.panelStatusLine.output.parse((await response.json()).result);
}

export function mountProviderUsagePanel(doc: Document, pluginId: string, request = requestSnapshot) {
  const win = doc.defaultView!;
  let panel: HTMLElement | null = null;
  let input: PanelInput | null = null;
  let pending: AbortController | null = null;
  let content: HTMLElement | null = null;
  let frame: number | null = null;

  const draw = () => {
    if (!content || !panel) return;
    const cards = [...panel.querySelectorAll<HTMLElement>('[role="tabpanel"] section')]
      .filter(card => card.firstElementChild?.querySelector('h3[title="Antigravity"]'));
    if (cards.length === 1) {
      if (content.parentElement !== cards[0]) cards[0]!.append(content);
    } else {
      content.remove();
    }
  };
  const refresh = () => {
    if (!input || pending) return;
    const controller = new AbortController();
    pending = controller;
    void request(pluginId, input, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      content?.remove();
      content = result ? snapshotContent(doc, pluginId, result) : null;
      draw();
    }).catch(() => { /* Keep the last snapshot on transport failure. */ }).finally(() => {
      if (pending === controller) pending = null;
    });
  };
  const scan = () => {
    frame = null;
    const nextPanel = doc.querySelector<HTMLElement>(panelSelector);
    const machineName = nextPanel?.querySelector('[data-provider-usage-header] button[aria-haspopup="menu"]')
      ?.textContent?.trim() || null;
    let selectedHostId: string | null = null;
    try { selectedHostId = win.localStorage.getItem(selectedMachineKey); } catch { /* Names still identify unique hosts. */ }
    if (nextPanel !== panel || machineName !== (input?.machineName ?? null) || (input && input.selectedHostId !== selectedHostId)) {
      pending?.abort();
      pending = null;
      content?.remove();
      content = null;
      panel = nextPanel;
      input = machineName ? { machineName, selectedHostId } : null;
      refresh();
    }
    draw();
  };
  // ponytail: BB has no extension slot inside the built-in footer card.
  const observer = new win.MutationObserver(() => {
    if (frame === null) frame = win.requestAnimationFrame(scan);
  });
  observer.observe(doc.body, { childList: true, subtree: true, characterData: true });
  const onClick = (event: MouseEvent) => {
    if (!(event.target instanceof win.Element)) return;
    const button = event.target.closest('button[aria-label="Reload provider usage"], button:has([data-icon="RotateCcw"])');
    if (button && panel?.contains(button) && button.closest("[data-provider-usage-header]")) refresh();
  };
  doc.addEventListener("click", onClick);
  scan();
  return () => {
    observer.disconnect();
    if (frame !== null) win.cancelAnimationFrame(frame);
    doc.removeEventListener("click", onClick);
    pending?.abort();
    content?.remove();
  };
}
