// Exercise the real conversation component in a browser. No credentials, provider, server or database.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, ".data/growth-partner-qa");
await fs.mkdir(out, { recursive: true });
const pw = process.env.PLAYWRIGHT_MODULE ?? "playwright";
const { chromium } = await import(pw === "playwright" || pw.startsWith("file:") ? pw : pathToFileURL(pw).href);
const result = await build({
  absWorkingDir: root, entryPoints: ["tests/support/growth-partner-browser.tsx"],
  bundle: true, write: false, format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "conversation-fixtures", setup(builder) {
    builder.onResolve({ filter: /^next\/link$|^@\/app\/actions\/ai-growth-partner-conversation$/ }, ({ path }) => ({ path, namespace: "local" }));
    builder.onLoad({ filter: /.*/, namespace: "local" }, ({ path: id }) => ({
      contents: id === "next/link"
        ? "import React from 'react'; export default React.forwardRef(({href,children,prefetch,...props},ref)=>React.createElement('a',{href,ref,...props},children));"
        : "export const refreshGrowthPartnerConversationAction=async()=>window.partnerSimulation.refresh(); export const loadOlderGrowthPartnerMessagesAction=async()=>{throw Error('No earlier fixture history')}; export const searchGrowthPartnerConversationAction=async()=>({ok:true,data:[]});",
      resolveDir: root,
    }));
  } }],
});
const cssPath = path.join(root, "src/app/globals.css");
const source = (await fs.readFile(cssPath, "utf8")).replace('@import "tailwindcss";', '@import "tailwindcss" source(none);');
const css = (await postcss([tailwind()]).process(`${source}
@source "../components/growth-partner";
@source "../components/ui";
@source "../components/markdown.tsx";
@source "../../tests/support/growth-partner-browser.tsx";`, { from: cssPath })).css;

// The browser intercepts the entire origin, including the initial document.
const origin = "http://127.0.0.1:32171";
const browser = await chromium.launch({ headless: true });
const report = { scope: "Synthetic browser and in-memory messages only", checks: [], errors: [], unexpectedRequests: [], screenshots: [] };
try {
  for (const [width, theme] of [[320, "light"], [390, "dark"], [1440, "light"], [1440, "dark"]]) {
    const key = width + "-" + theme;
    const check = (label, pass) => {
      assert.ok(pass, key + " " + label);
      report.checks.push(key + " " + label);
    };
    const context = await browser.newContext({ viewport: { width, height: width < 600 ? 812 : 900 }, serviceWorkers: "block", reducedMotion: "reduce" });
    try {
      await context.routeWebSocket("**/*", (socket) => { report.unexpectedRequests.push("websocket"); socket.close(); });
      await context.route("**/*", (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET") {
          if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body:
            `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><title>Local conversation QA</title><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>` });
          if (url.pathname === "/app.js") return route.fulfill({ contentType: "text/javascript", body: result.outputFiles[0].text });
          if (url.pathname === "/app.css") return route.fulfill({ contentType: "text/css", body: css });
        }
        report.unexpectedRequests.push(request.resourceType());
        return route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      page.on("pageerror", (error) => report.errors.push(error.message));
      const screenshot = async (state) => {
        const file = state + "-" + key + ".png";
        check(state + " fits screen", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.screenshot({ path: path.join(out, file), fullPage: true, animations: "disabled" });
        report.screenshots.push(file);
      };
      const button = (name) => page.getByRole("button", { name, exact: true });
      const send = button("Send");
      const counts = () => page.evaluate(() => window.partnerSimulation.counts());
      const editor = page.getByLabel("Message the AI Growth Partner", { exact: true });
      await page.goto(origin);
      await page.getByRole("button", { name: /Which leads should we follow up on/ }).click();
      check("Suggestion is an editable draft", await editor.inputValue() === "Which leads should we follow up on?" && await send.isDisabled());
      await button("Check again").click();
      await page.getByText("Draft only.", { exact: true }).waitFor({ state: "hidden" });
      check("Ready after check without sending", await send.isEnabled() && (await counts()).sends === 0);
      await screenshot("ready");
      await send.click();
      await page.getByText("Checking your open follow-ups").waitFor();
      await page.getByText("Reviewing Riverstone Café…", { exact: true }).waitFor();
      check("One submission through split UTF-8 frames", (await counts()).sends === 1);
      await page.evaluate(() => window.partnerSimulation.approvePrompt());
      const review = page.getByRole("link", { name: "Review approval" });
      check("Action requires a decision", await review.getAttribute("href") === "/approvals");
      await screenshot("approval");
      await page.evaluate(() => window.partnerSimulation.finish(false));
      check("Saved answer links to work", await page.getByRole("link", { name: "View work" }).getAttribute("href") === "/work?job=local-work");
      check("Approval progress clears after completion", await review.count() === 0);
      await screenshot("saved");
      await editor.fill("Check only my saved follow-ups.");
      await editor.press("Enter");
      await button("Stop response").waitFor();
      await page.evaluate(() => window.partnerSimulation.finish(true));
      await page.getByText(/The saved reply is available again/).waitFor();
      check("History recovers a dropped response without replay", (await counts()).sends === 2);
      await editor.fill("Summarize today's schedule");
      await send.click();
      await button("Stop response").click();
      await page.getByText("Stopped", { exact: true }).waitFor();
      const labels = page.locator('[data-evidence-class="model_response"]');
      check("Only the two saved answers are attributed after Stop", await labels.count() === 2 && await page.getByText("No reply text was saved.").isVisible());
      await editor.fill("This stays a draft");
      await page.waitForFunction(() => !document.querySelector("#growth-partner-message")?.form?.querySelector("button[type=submit]")?.disabled);
      check("Stop on a separate server frees the composer", (await counts()).stops === 1 && (await counts()).sends === 3);
      await page.evaluate(() => window.partnerSimulation.setConnectionBlocked(true));
      await editor.fill("Which appointment needs preparation?");
      await send.click();
      await page.getByText("Draft only.", { exact: true }).waitFor();
      const rejected = page.getByText("Your question is saved. Check the Partner connection before retrying.", { exact: true });
      await rejected.waitFor();
      await editor.fill("Save this draft while the connection is checked.");
      await editor.press("Enter");
      check("Rejected connection pauses every send", await send.isDisabled() && (await counts()).sends === 4);
      check("A short multiline draft stays readable", await editor.evaluate((field) => field.scrollHeight <= field.clientHeight + 1));
      check("One inline explanation for the rejected turn", await rejected.count() === 1);
      check("The rejected turn has no model attribution", await labels.count() === 2);
      await screenshot("connection");
      const draft = await editor.inputValue();
      await editor.fill("Review the saved draft.\n".repeat(32));
      check("Long drafts scroll within a bounded composer", await editor.evaluate((field) =>
        field.clientHeight <= 209 && field.scrollHeight > field.clientHeight && field.getBoundingClientRect().width <= innerWidth));
      await editor.fill(draft);
      await page.evaluate(() => window.partnerSimulation.setConnectionBlocked(false));
      await button("Check again").click();
      await page.getByText("Draft only.", { exact: true }).waitFor({ state: "hidden" });
      check("Recovery keeps draft without retrying", await send.isEnabled() && (await editor.inputValue()).startsWith("Save this draft") && (await counts()).sends === 4);
      await page.evaluate(() => window.partnerSimulation.changeWorkspace());
      await button("Refresh conversation").click();
      await page.getByText("This conversation has changed").waitFor();
      check("Workspace switch hides the previous conversation", await editor.count() === 0 && await page.getByText(/Riverstone/).count() === 0 && (await counts()).sends === 4);
    } catch (error) {
      await context.pages()[0]?.screenshot({ path: path.join(out, "failure-" + key + ".png"), fullPage: true }).catch(() => {});
      throw error;
    } finally { await context.close(); }
  }
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.unexpectedRequests, []);
  console.log(JSON.stringify({ checks: report.checks.length, screenshots: report.screenshots.length, unexpectedRequests: 0, errors: 0 }));
} finally {
  await browser.close();
  await fs.writeFile(path.join(out, "report.json"), JSON.stringify(report, null, 2));
}
