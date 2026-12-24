import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import Papa from "papaparse";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
// Mac coordinator can use installed Chrome. Hera can explicitly identify its
// isolated headless-shell fallback; this does not claim native Chrome acceptance.
const browser = await chromium.launch({ executablePath: process.env.PDF_BROWSER_EXECUTABLE || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true });
const origin = process.env.PDF_TEST_ORIGIN || "http://127.0.0.1:5198";
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ timezoneId: "America/Los_Angeles", viewport: { width, height: 900 } });
    const requests = [], errors = [];
    page.on("request", request => requests.push(request.url()));
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin + "/pdf-test.html?sides");
    const button = page.getByRole("button", { name: "Download entire session actor sides PDF", exact: true });
    await button.waitFor();
    assert.ok(!requests.some(url => /jspdf|screenplay-pdf|NotoSansMono/.test(url)), "no PDF library/font before click");
    assert.equal(await button.getAttribute("title"), "Download entire session actor sides as PDF");
    await page.getByRole("combobox", { name: "Transcript format", exact: true }).selectOption("true");
    assert.equal(await button.count(), 0);
    const csv = page.getByRole("button", { name: "Download entire transcript table CSV" });
    const csvReady = page.waitForEvent("download");
    await csv.click();
    const file = await csvReady;
    assert.equal(file.suggestedFilename(), "cp_first_pl_last_2026_11_15_16_07-transcript.csv");
    const parsed = Papa.parse(await readFile(await file.path(), "utf8"), { header: true });
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.data.length, 207);
    assert.equal(parsed.data[0]["Clip ID"], "synthetic-0");
    assert.equal(parsed.data.at(-1)["Clip ID"], "synthetic-204");
    const chat = parsed.data.find(row => row.Type === "team chat · dead");
    assert.equal(chat.Handle, "' =1+1");
    assert.equal(chat["Steam ID"], "76561198000000001");
    assert.equal(chat.Line, 'First, "quoted"\nsecond line');
    assert.ok(parsed.data.some(row => row.Type === "Event" && row.Line === "The round begins."));
    assert.ok(!requests.some(url => /jspdf|screenplay-pdf|NotoSansMono/.test(url)), "CSV never loads the PDF renderer");
    await page.getByRole("combobox", { name: "Transcript format", exact: true }).selectOption("false");
    assert.equal(await csv.count(), 0);
    await page.evaluate(() => { window.pdfRequests.length = 0; });
    await button.and(page.locator(":enabled")).waitFor();
    await button.focus();
    const downloadPromise = page.waitForEvent("download");
    await page.keyboard.press("Enter");
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), "cp_first_pl_last_2026_11_15_16_07-screenplay.pdf");
    const path = await download.path();
    const text = execFileSync("pdftotext", [path, "-"], { encoding: "utf8" });
    assert.doesNotMatch(text, /preceding cue|featured actor|\(cue\)/i);
    for (const label of ["Line0", "Line100", "Line204", "CP_FIRST", "PL_LAST", "The round begins.", "[U+1F600]"]) assert.ok(text.includes(label), label);
    const exportRequests = (await page.evaluate(() => window.pdfRequests)).filter(url => new URL(url).searchParams.has("token"));
    assert.deepEqual(exportRequests.map(url => new URL(url).searchParams.get("cursor")), [null, "100", "200", null]);
    assert.ok(exportRequests.every(url => !new URL(url).searchParams.has("clipId")));
    if (width <= 600) await page.getByRole("button", {name:"Player events",exact:true}).click();
    else await page.getByRole("checkbox", {name:"Player Events",exact:true}).uncheck();
    await page.locator(".transcript-reader[aria-busy=false]").waitFor();
    const hiddenPromise = page.waitForEvent("download");
    await button.click();
    const hidden = await hiddenPromise;
    assert.ok(!execFileSync("pdftotext", [await hidden.path(), "-"], { encoding: "utf8" }).includes("The round begins."));
    await page.locator(".transcript-view-tools").screenshot({ path: `/tmp/tf2-pdf-icon-${width}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
  {
    const page = await browser.newPage({ timezoneId: "America/Los_Angeles", viewport: { width: 390, height: 844 } });
    await page.goto(origin + "/pdf-test.html");
    assert.equal(await page.getByRole("combobox", { name: "Transcript format", exact: true }).inputValue(), "false");
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download entire screenplay PDF", exact: true }).click();
    const download = await pending;
    assert.equal(download.suggestedFilename(), "cp_first_pl_last_2026_11_15_16_07-screenplay.pdf");
    const text = execFileSync("pdftotext", [await download.path(), "-"], { encoding: "utf8" });
    assert.doesNotMatch(text, /^\s*(?:DEMO )?SCREENPLAY\s*$|Player events:|Text chat is marked separately/m);
    assert.ok(text.includes("Line0") && text.includes("Line204"));
    assert.ok(!text.includes("(cue)"), "cue annotations belong to actor sides");
    await page.close();
  }
  for (const mode of ["withdrawn", "finalwithdrawn", "slow"]) {
    const page = await browser.newPage();
    let downloads = 0;
    page.on("download", () => downloads++);
    await page.goto(`${origin}/pdf-test.html?${mode}`);
    await page.getByRole("button", { name: "Download entire screenplay PDF", exact: true }).click();
    if (mode === "slow") {
      await page.getByRole("button", { name: "Cancel PDF download" }).click();
      await page.getByText("PDF download cancelled.", { exact: true }).waitFor();
    } else await page.getByText("Couldn’t download this screenplay. Try again using the download button.", { exact: true }).waitFor();
    await page.waitForTimeout(2200);
    assert.equal(downloads, 0);
    assert.ok(!(await page.locator("body").innerText()).includes("withdrawn private identity"));
    await page.close();
  }
  console.log("PDF browser checks passed: lazy load, keyboard, native downloads, complete ordered scope, sides, events, withdrawal and cancellation.");
} finally { await browser.close(); }
