// Run separately with npm run test:documents. Every browser request is intercepted.
// Uses real Salix views, Supabase's browser client and the document API with isolated storage.
import { chromium } from "playwright-core";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { createApiHarness } from "./documentHarness.js";

const origin = "http://salix.test";
const executablePath = process.env.CHROMIUM_PATH || (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
const browser = await chromium.launch({ executablePath });
const errors = [];
const coaches = [
  { id: "c1", profile_id: "admin", first_name: "Ana", last_name: "Beispiel", role: "headAdmin" },
  { id: "c2", profile_id: "coach", first_name: "Ben", last_name: "Muster", role: "adminCoach" }
];
const players = [
  { id: "player-1", profile_id: "profile-player-1", unit: "QB", first_name: "Tom", last_name: "Test" },
  { id: "player-2", profile_id: "profile-player-2", unit: "RB", first_name: "Ina", last_name: "Test" }
];
const read = file => readFile(new URL("../" + file, import.meta.url));
const button = (parent, name) => parent.getByRole("button", { name, exact: true });

async function session(harness, role, profileId, width) {
  const context = await browser.newContext({
    serviceWorkers: "block", viewport: { width, height: 844 }, isMobile: width <= 520, hasTouch: width <= 520
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", dialog => {
    if (dialog.type() !== "confirm") errors.push(dialog.message());
    return dialog.accept();
  });
  const storage = harness.adminClient.storage;
  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (body, status = 200) => route.fulfill({ json: body, status });
    const js = body => route.fulfill({ body, contentType: "text/javascript" });
    if (url.hostname === "cdn.jsdelivr.net") return js(await read("node_modules/@supabase/supabase-js/dist/umd/supabase.js"));
    if (url.hostname === "download.invalid") {
      const file = storage.objects.get(path.slice(1));
      assert.ok(file);
      harness.opened = path.slice(1);
      return route.fulfill({ body: file.body, contentType: "application/pdf" });
    }
    assert.equal(url.origin, origin);
    if (path === "/") return route.fulfill({ body: await read("index.html"), contentType: "text/html" });
    if (path === "/css/styles.css") return route.fulfill({ body: await read("css/styles.css"), contentType: "text/css" });
    if (path === "/js/supabaseClient.js") return js(`
      const supabaseClient = window.supabase.createClient(location.origin, "test-public-key", {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
      });
      supabaseClient.auth.getSession = async () => ({ data: { session: {
        user: { id: "${profileId}" }, access_token: "local-test"
      } } });
    `);
    if (path.startsWith("/js/") && path.endsWith(".js")) return js(await read(path.slice(1)));
    if (path.startsWith("/rest/v1/")) {
      const table = path.split("/").pop();
      if (table === "profiles") return json({ id: profileId, role, active: true });
      const rows = table === "coaches" ? coaches : table.startsWith("players") ? players : [];
      if (url.searchParams.has("profile_id")) return json(rows.find(row => row.profile_id === profileId));
      return json(rows);
    }
    if (path === "/api/coach-responses") return json({ success: true, coaches: [] });
    if (path === "/api/documents") {
      assert.equal(req.headers().authorization, "Bearer local-test");
      const res = await harness.call({
        method: req.method(), body: req.postDataJSON() || {}, query: Object.fromEntries(url.searchParams), role, profileId
      });
      if (req.postDataJSON()?.action === "finalize-upload" && !harness.interrupted) {
        assert.equal(res.statusCode, 200);
        harness.interrupted = true;
        return route.abort("connectionreset");
      }
      return json(res.body, res.statusCode);
    }
    const prefix = "/storage/v1/object/upload/sign/salix-documents/";
    if (path.startsWith(prefix)) {
      const key = path.slice(prefix.length);
      assert.equal(req.method(), "PUT");
      assert.equal(url.searchParams.get("token"), "token-for-" + key);
      const data = await new Response(req.postDataBuffer(), {
        headers: { "content-type": req.headers()["content-type"] }
      }).formData();
      const pdf = [...data.values()].find(value => value instanceof Blob);
      storage.putFile(key, Buffer.from(await pdf.arrayBuffer()));
      return json({ Key: key });
    }
    if (path.startsWith("/icons/") || path.endsWith(".webmanifest")) return route.fulfill({ status: 204 });
    errors.push(path);
    return route.abort();
  });
  await page.goto(origin);
  await page.locator("#roleBadge").filter({ hasText: { headAdmin: "Admin", adminCoach: "Coach", player: "Spieler" }[role] }).waitFor();
  assert.equal(await button(page, "Coaches").count(), role === "headAdmin" ? 1 : 0);
  return page;
}

async function checkFit(page) {
  const outside = await page.locator("#content :is(button,input,summary,.documentFile,.documentFolderCard,select)").evaluateAll(els =>
    els.filter(el => {
      const rect = el.getBoundingClientRect();
      return rect.width && (rect.left < -1 || rect.right > innerWidth + 1);
    }).map(el => el.outerHTML.substring(0, 120)));
  assert.deepEqual(outside, []);
}

async function run(width) {
  const api = createApiHarness();
  const storage = api.adminClient.storage;
  const admin = await session(api, "headAdmin", "admin", width);
  await button(admin, "Coaches").click();
  assert.deepEqual(await admin.locator("#coachRole option").allTextContents(), ["Coach", "Admin"]);
  assert.deepEqual(await admin.locator("td[data-label=Rolle]").allTextContents(), ["Admin", "Coach"]);
  await button(admin, "Mein Profil").click();
  assert.match(await admin.locator("#content").innerText(), /Rolle: Admin/);
  const page = await session(api, "adminCoach", "coach", width);
  await button(page, "Mein Profil").click();
  assert.match(await page.locator("#content").innerText(), /Rolle: Coach/);
  await button(page, "Dokumente").click();
  await page.locator("#documentNewFolderName").waitFor();
  const create = async (name, units, parent) => {
    if (!await page.locator("#documentNewFolderName").isVisible()) await page.locator(".documentCreateFolderCard summary").click();
    await page.locator("#documentNewFolderName").fill(name);
    if (parent) await page.locator("#documentNewFolderParent").selectOption({ label: parent });
    for (const unit of units) await page.locator(".documentCreateFolderCard .documentUnitOption").getByText(unit, { exact: true }).click();
    await checkFit(page);
    await button(page, "Ordner anlegen").click();
    await page.locator(".documentFolderToggle").getByText(name, { exact: true }).waitFor();
  };
  assert.ok(!await page.locator("#pwaInstallButton").isVisible());
  await create("Entwurf", []);
  await page.reload();
  await button(page, "Dokumente").click();
  await page.locator(".documentFolderToggle").getByText("Entwurf", { exact: true }).click();
  await button(page, "Löschen").click();
  await page.getByText("Noch keine Ordner vorhanden.").waitFor();
  await create("Offense", ["QB", "RB"]);
  await create("Zweiter", []);
  await page.locator(".documentFolderActions").last().getByRole("button", { name: "Ordner nach oben" }).click();
  await page.locator(".documentFolderTitle").first().filter({ hasText: "Zweiter" }).waitFor();
  await page.locator(".documentFolderActions").first().getByRole("button", { name: "Löschen", exact: true }).click();
  await page.locator(".documentFolderTitle").first().filter({ hasText: "Offense" }).waitFor();
  await create("Vorbereitung", ["QB"], "Offense");
  const sub = page.locator(".documentFolderCard .documentFolderCard").first();
  assert.equal(await page.locator(".documentFolderActions .dangerButton").first().isDisabled(), true);
  await button(sub, "Bearbeiten").click();
  await sub.getByLabel("Ordnername").fill("Spielzüge");
  await button(sub, "Speichern").click();
  await page.locator(".documentFolderToggle").getByText("Spielzüge", { exact: true }).waitFor();
  await sub.locator("summary").click();
  const pdfPage = await browser.newPage();
  await pdfPage.setContent("<h1>Salix Testdokument</h1>");
  const pdf = await pdfPage.pdf();
  await pdfPage.close();
  await sub.locator("input[type=file]").setInputFiles({ name: "Test.pdf", mimeType: "application/pdf", buffer: pdf });
  await checkFit(page);
  await button(sub, "PDF hochladen").click();
  await sub.getByText("Test.pdf", { exact: true }).waitFor();
  assert.ok(api.interrupted);
  assert.equal((await api.call()).body.files.length, 1);
  await button(sub.locator(".documentFile"), "Bearbeiten").click();
  await sub.getByLabel("Zielordner").selectOption({ label: "Offense" });
  await sub.getByLabel("Dateiname").fill("Überblick");
  await checkFit(page);
  await button(sub.locator(".documentFile"), "Speichern").click();
  await page.getByText("Überblick.pdf", { exact: true }).waitFor();
  await button(sub, "Löschen").click();
  await sub.waitFor({ state: "detached" });
  await checkFit(page);

  const qb = await session(api, "player", "profile-player-1", width);
  const rb = await session(api, "player", "profile-player-2", width);
  for (const p of [qb, rb]) {
    await button(p, "Dokumente").click();
    await p.getByText("Offense", { exact: true }).click();
    assert.equal(await p.locator(".documentStorageCard,.dangerButton,.documentCreateFolderCard").count(), 0);
  }
  assert.equal(await button(rb, "Öffnen").count(), 0);
  const opened = qb.waitForEvent("popup");
  const download = qb.context().waitForEvent("response", {
    predicate: res => res.url().startsWith("https://download.invalid/"), timeout: 5000
  });
  await button(qb, "Öffnen").click();
  const popup = await opened;
  const response = await download;
  assert.equal(response.status(), 200);
  assert.equal(response.headers()["content-type"], "application/pdf");
  await popup.close();
  assert.deepEqual(storage.objects.get(api.opened)?.body, pdf);
  await api.call({ method: "POST", body: { action: "set-secondary-unit", playerId: "player-2", unit: "QB" } });
  await button(rb, "Aktualisieren").click();
  await button(rb, "Öffnen").waitFor();
  await checkFit(rb);
  await api.call({ method: "POST", body: { action: "set-secondary-unit", playerId: "player-2", unit: "" } });
  await button(rb, "Aktualisieren").click();
  await button(rb, "Öffnen").waitFor({ state: "detached" });
  await button(page.locator(".documentFile"), "Löschen").click();
  await page.locator(".documentFeedback.isError").waitFor();
  assert.ok(storage.objects.has(api.opened), "old coach view must not delete files after a concurrent edit");
  storage.fail.remove = { status: 503 };
  await button(page.locator(".documentFile"), "Löschen").click();
  await button(page, "Löschen abschließen").waitFor();
  delete storage.fail.remove;
  await button(page, "Löschen abschließen").click();
  await page.locator(".documentFile").waitFor({ state: "detached" });
  assert.ok(!storage.objects.has(api.opened));
  await button(page, "Löschen").click();
  await page.getByText("Noch keine Ordner vorhanden.").waitFor();
  storage.fail.list = { status: 503 };
  await button(admin, "Dokumente").click();
  await button(admin, "Erneut versuchen").waitFor();
  delete storage.fail.list;
  await button(admin, "Erneut versuchen").click();
  await admin.getByText("Noch keine Ordner vorhanden.").waitFor();
  assert.equal((await api.call()).body.storage.usedBytes, 0);
  for (const p of [page, qb, rb, admin]) await p.context().close();
  assert.deepEqual(errors, []);
  console.log("OK", width, "px, roles, folders, PDF, units, stale edit, retry and deletion");
}

try {
  for (const width of [390, 320, 1280]) await run(width);
} catch (error) {
  for (const context of browser.contexts()) {
    for (const p of context.pages()) console.error((await p.locator("body").innerText({timeout:1500}).catch(() => "")).slice(-600));
  }
  console.error(errors);
  throw error;
} finally {
  await browser.close();
}
