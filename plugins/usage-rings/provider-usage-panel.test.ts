import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { mountProviderUsagePanel } from "./provider-usage-panel.ts";

test("refreshes the existing Antigravity card once per open and on its reload button", async () => {
  const dom = new JSDOM("", { pretendToBeVisual: true, url: "http://localhost" });
  const doc = dom.window.document;
  const panel = '<section data-testid="plugin-sidebar-footer-disclosure-bb--provider-usage-usage">'
    + '<header data-provider-usage-header><button aria-haspopup="menu">Mac</button>'
    + '<button aria-label="Reload provider usage">Refresh</button></header>'
    + '<div role="tabpanel"><section><div><h3 title="Antigravity">Antigravity</h3></div>'
    + '<p>Provider usage error</p></section></div></section>';
  const tick = () => new Promise(resolve => dom.window.requestAnimationFrame(() => dom.window.requestAnimationFrame(resolve)));
  let requests = 0;
  const dispose = mountProviderUsagePanel(doc, "usage-rings", async (_pluginId, input) => {
    assert.deepEqual(input, { machineName: "Mac", selectedHostId: null });
    requests++;
    return {
      usage: {
        status: "ok", accountEmail: null, planLabel: null, statusLineObservedAt: 123,
        windows: [{ label: "Five-hour limit", usedPercent: requests, resetsAt: null, group: "Gemini Models" }],
      },
      refreshError: null,
    };
  });
  const content = () => doc.querySelectorAll("[data-usage-rings-status-line]");
  try {
    assert.equal(requests, 0);
    doc.body.innerHTML = panel;
    await tick();
    assert.equal(requests, 1);
    assert.equal(content().length, 1);
    assert.match(content()[0]!.textContent!, /Gemini Models/);
    const row = content()[0]!.querySelector(".usage-rings-status-line-row")!;
    assert.deepEqual([...row.children].map(cell => cell.textContent), ["5h", "", "1%", "—"]);
    assert.equal(row.querySelector<HTMLElement>(".usage-rings-status-line-track > span")!.style.width, "2%");

    doc.querySelector<HTMLButtonElement>('[aria-label="Reload provider usage"]')!.click();
    await tick();
    assert.equal(requests, 2);
    assert.equal(content().length, 1);

    doc.body.replaceChildren();
    await tick();
    doc.body.innerHTML = panel;
    await tick();
    assert.equal(requests, 3);
    assert.equal(content().length, 1);
  } finally {
    dispose();
    assert.equal(content().length, 0);
    dom.window.close();
  }
});

test("renders Workspace/Team plan notice when statusLine returns no quota windows", async () => {
  const dom = new JSDOM("", { pretendToBeVisual: true, url: "http://localhost" });
  const doc = dom.window.document;
  const tick = () => new Promise(resolve => dom.window.requestAnimationFrame(() => dom.window.requestAnimationFrame(resolve)));
  const dispose = mountProviderUsagePanel(doc, "usage-rings", async () => ({
    usage: {
      status: "ok",
      accountEmail: "user@company.com",
      planLabel: "Gemini Teams Premium",
      statusLineObservedAt: 456,
      windows: [],
    },
    refreshError: null,
  }));
  try {
    doc.body.innerHTML = '<section data-testid="plugin-sidebar-footer-disclosure-bb--provider-usage-usage">'
      + '<header data-provider-usage-header><button aria-haspopup="menu">Mac</button></header>'
      + '<div role="tabpanel"><section><div><h3 title="Antigravity">Antigravity</h3></div></section></div></section>';
    await tick();
    const block = doc.querySelector("[data-usage-rings-status-line]");
    assert.ok(block);
    assert.match(block.textContent!, /user@company\.com · Gemini Teams Premium/);
    assert.match(block.textContent!, /Тариф Gemini Teams Premium не отдаёт процентные 5-часовые и недельные лимиты/);
  } finally {
    dispose();
    dom.window.close();
  }
});
