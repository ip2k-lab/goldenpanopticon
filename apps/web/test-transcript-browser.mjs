import assert from "node:assert/strict";
import { chromium } from "playwright";
// This must use the installed Google Chrome, never a bundled Chromium substitute.
const browser = await chromium.launch({
  executablePath:
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
const testBase = process.env.TEST_BASE_URL ?? "http://127.0.0.1:5197";
try {
  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${testBase}/transcript-test.html`);
    await page.locator(".screenplay-paper").waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.locator(".screenplay-paper").count(), 1);
    assert.equal(await page.locator(".screenplay-line-tools").count(), 0);
    const dialogue = page.locator(".screenplay-dialogue").first();
    assert.equal(await page.getByRole("combobox", { name: "Selection", exact: true }).inputValue(), "playback");
    if (viewport.width <= 600) assert.equal(await page.getByRole("button", { name: "Continue playback", exact: true }).getAttribute("aria-pressed"), "true");
    else assert.equal(await page.getByRole("checkbox", { name: "Continue", exact: true }).isChecked(), true);
    await dialogue.hover();
    assert.equal(await dialogue.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(238, 229, 201)", "playback hover covers the dialogue");
    await page.getByRole("combobox", { name: "Selection", exact: true }).selectOption("line");
    const hoveredWord = dialogue.locator("[data-word-key]").first();
    await hoveredWord.hover();
    assert.equal(await dialogue.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(238, 229, 201)", "hover covers the spoken paragraph");
    assert.equal(await hoveredWord.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)", "hover paints no isolated word");
    await hoveredWord.click();
    await page.getByText("Added dialogue to cart", { exact: true }).waitFor();
    assert.equal(await dialogue.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(213, 227, 208)");
    assert.equal(await dialogue.locator(".sr-only").first().textContent(), "In cart. ");
    assert.deepEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem("panopticon.cart.v1")).map(
        ({ snapshot, clip_id }) => ({ snapshot, clip_id }),
      )),
      [{ snapshot: "1", clip_id: "synthetic-0" }],
      "screenplay Cart uses the response snapshot and original clip",
    );
    await page.reload();
    await page.locator(".screenplay-paper").waitFor();
    await page.getByRole("combobox", { name: "Selection", exact: true }).selectOption("line");
    assert.equal(await dialogue.getAttribute("class"), "screenplay-dialogue in-cart", "highlight survives reload");
    await dialogue.locator("[data-word-key]").first().click({ button: "right" });
    await page.getByRole("menuitem", { name: "Details" }).click();
    const inspectorToggle = page.getByRole("button", { name: "Remove line from cart" });
    assert.equal(await inspectorToggle.getAttribute("aria-pressed"), "true");
    await inspectorToggle.click();
    assert.equal(await page.getByRole("button", { name: "Add line to cart" }).getAttribute("aria-pressed"), "false");
    await page.getByRole("button", { name: "Add line to cart" }).click();
    await page.getByRole("button", { name: "Close details" }).click();
    await dialogue.locator("[data-word-key]").first().click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("panopticon.cart.v1")).length === 0);
    assert.equal(await dialogue.getAttribute("class"), "screenplay-dialogue");
    await dialogue.locator("[data-word-key]").first().click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("panopticon.cart.v1")).length === 1);
    await page.getByRole("combobox", { name: "Selection", exact: true }).selectOption("words");
    await page.locator('[data-word-key="synthetic-0:0"]').click();
    await page.getByText("1 selected word", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Clear selection" }).click();
    await page
      .getByText("Synthetic speaker 2 headshots Synthetic speaker 1.", {
        exact: true,
      })
      .waitFor();
    await page
      .getByText("Synthetic speaker 2 rocket-jumps.", { exact: true })
      .waitFor();
    await page
      .getByText(
        "Synthetic speaker 2 destroys Synthetic speaker 1’s Sentry Gun.",
        { exact: true },
      )
      .waitFor();
    assert.equal(await page.locator("select").count(), 0);
    await page.locator(".screenplay-location").focus();
    await page.getByRole("tooltip").waitFor({ state: "visible" });
    assert.equal(
      await page.locator(".screenplay-slug").count(),
      1,
      "global voice preserves location",
    );
    // A real drag starts on a playable link and crosses metadata between lines.
    // Reversing direction at phone width exercises the backwards native Range.
    const words = page.locator("[data-word-key]");
    const backwards = viewport.width < 500;
    const start = words.nth(backwards ? 4 : 1);
    const end = words.nth(backwards ? 1 : 4);
    await start.evaluate(node => node.scrollIntoView({ block: "center" }));
    async function point(locator) {
      return locator.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getClientRects()[0];
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
    }
    const from = await point(start);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await end.evaluate(node => node.scrollIntoView({ block: "center" }));
    const to = await point(end);
    await page.mouse.move(to.x, to.y, { steps: 16 });
    await page.mouse.up();
    await page.getByText("4 selected words", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("panopticon.cart.v1")).length), 1, "highlighting alone leaves the cart untouched");
    // Roving focus is independent of selection: one Tab entry per spoken line.
    assert.equal(await page.locator('[data-word-key][tabindex="0"]').count(), 2);
    const firstWord = page.locator('[data-word-key="synthetic-0:0"]');
    await firstWord.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.wordKey), "synthetic-0:1");
    await page.keyboard.press("End");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.wordKey), "synthetic-0:2");
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.wordKey), "synthetic-0:2");
    await page.keyboard.press("Home");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.wordKey), "synthetic-0:0");
    await page.getByText("4 selected words", { exact: true }).waitFor();
    await page.keyboard.press("Tab");
    assert.notEqual(await page.evaluate(() => document.activeElement.dataset.wordKey), "synthetic-0:1");
    assert.equal(await page.getByRole("link", { name: "Skip to transcript pages" }).count(), 0);
    const originalUrl = page.url();
    await page
      .locator('[data-word-key="synthetic-1:1"]')
      .dispatchEvent("click", { detail: 1 });
    assert.equal(
      page.url(),
      originalUrl,
      "drag-ending click preserves native selection without navigation",
    );
    assert.equal(
      await page.locator(".transcript-selection-text").textContent(),
      "bravo charlie Delta echo",
    );
    await page.getByRole("button", { name: "Add Selection to Cart", exact: true }).click();
    await page.getByText("Added selected dialogue to cart", { exact: true }).waitFor();
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("panopticon.cart.v1")));
    assert.equal(stored.length, 2, "explicit addition stores one excerpt and no extra whole line");
    assert.equal(stored[1].transcript, "bravo charlie Delta echo");
    assert.equal(stored[1].speaker_name, "Multiple");
    assert.deepEqual(stored[1].speakers, [
      { steam_id: "76561198000000001", speaker_name: "Synthetic speaker 1" },
      { steam_id: "76561198000000002", speaker_name: "Synthetic speaker 2" },
    ]);
    await page
      .getByRole("button", { name: "Preview edited selection", exact: true })
      .click();
    const download = page.getByRole("link", {
      name: "Download edited selection WAV",
    });
    await download.waitFor();
    assert.equal(
      await download.getAttribute("href"),
      await page
        .locator('audio[aria-label="Preview edited selection"]')
        .getAttribute("src"),
    );
    const wav = await page.evaluate(async () => {
      const url = document.querySelector(
        'a[download="edited-selection.wav"]',
      ).href;
      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      return {
        magic: String.fromCharCode(...bytes.slice(0, 4)),
        wave: String.fromCharCode(...bytes.slice(8, 12)),
        size: bytes.length,
      };
    });
    assert.deepEqual(wav, { magic: "RIFF", wave: "WAVE", size: 44144 });
    assert.deepEqual(await page.evaluate(() => window.testSelection.words), [
      { clip_id: "synthetic-0", word_index: 1 },
      { clip_id: "synthetic-0", word_index: 2 },
      { clip_id: "synthetic-1", word_index: 0 },
      { clip_id: "synthetic-1", word_index: 1 },
    ]);
    await page.getByRole("button", { name: "Clear selection" }).click();
    assert.equal(await download.count(), 0);
    await page.evaluate(() => getSelection().removeAllRanges());
    await page.locator('[data-word-key="synthetic-0:1"]').focus();
    await page.keyboard.press("Space");
    await page.locator('[data-word-key="synthetic-0:2"]').focus();
    await page.keyboard.press("Shift+Space");
    await page.getByText("2 selected words", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Add Selection to Cart", exact: true }).click();
    await page.waitForFunction(() => {
      const excerpt = JSON.parse(localStorage.getItem("panopticon.cart.v1")).at(-1);
      return excerpt.speaker_name === "Synthetic speaker 1" && excerpt.transcript === "bravo charlie";
    });
    await page.evaluate(() => getSelection().removeAllRanges());
    await page.locator('[data-word-key="synthetic-0:1"]').press("Enter");
    const offset = await page
      .locator('audio[aria-label="Full clip by Synthetic speaker 1"]')
      .evaluate((audio) => audio.currentTime);
    assert.ok(offset >= 0.1 && offset < 0.3, `sample seeking offset ${offset}`);
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => {
      const focused = document.activeElement.getBoundingClientRect();
      const player = document.querySelector(".line-player").getBoundingClientRect();
      return focused.top >= 0 && focused.bottom <= Math.min(innerHeight, player.top);
    }), true, "keyboard-focused word remains above sticky player");
    assert.equal(
      await page.locator('a[data-word-key="synthetic-1:3"]').count(),
      0,
      "untimed word must not advertise seek",
    );
    await page
      .getByRole("combobox", { name: "Transcript format", exact: true }).selectOption("true");
    await page.locator(".compact-demo-table").waitFor();
    assert.deepEqual(await page.locator(".compact-demo-table th").allTextContents(), ["Time", "Round Time", "Player", "Line", "Audio"]);
    assert.ok(await page.locator(".compact-demo-table a[download]").count());
    assert.ok(await page.locator(".compact-demo-table button[aria-label^=Play]").count());
    const tableCart = page.locator(".voice-line-table .cart-toggle");
    assert.equal(await tableCart.count(), 2);
    assert.equal(await tableCart.first().getAttribute("aria-pressed"), "true");
    await tableCart.first().click();
    await page.waitForFunction(() =>
      document.querySelector(".voice-line-table .cart-toggle")
        .getAttribute("aria-pressed") === "false",
    );
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
      "contained table",
    );
    await page
      .getByRole("combobox", { name: "Transcript format", exact: true }).selectOption("false");
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
      "no horizontal clipping",
    );
    if (process.env.TRANSCRIPT_SCREENSHOTS === "1")
      await page.screenshot({
        path: `.transcript-check-${viewport.width}.png`,
        fullPage: true,
      });
    await page.evaluate(() => localStorage.removeItem("panopticon.cart.v1"));
    await page.goto(`${testBase}/transcript-test.html?profile=1`);
    await page.getByRole("region", { name: "Recent recordings", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.querySelector(".profile-header").compareDocumentPosition(document.querySelector(".line-table")) & Node.DOCUMENT_POSITION_FOLLOWING), 4, "speaker identity precedes recent recordings");
    assert.deepEqual(
      (await page.locator(".speaker-profile h2").allTextContents()).slice(0, 3),
      ["Most-spoken words", "Actor sides · Synthetic speaker 2", "Starring In"],
    );
    assert.equal(await page.getByRole('link', {name:/^cp_synthetic, .*session synthetic-demo$/}).getAttribute('href'), '#transcript?demoId=synthetic-demo&highlightSteamId=76561198000000002');
    assert.equal(await page.getByRole('link', {name:'76561198000000002'}).getAttribute('href'), 'https://limoncellostats.com/hlstats.php?mode=playerinfo&player=987654321');
    const recent = page.getByRole('region', {name:'Recent recordings', exact:true});
    assert.equal(await recent.locator('tbody tr.playable-recording').count(), 1);
    assert.equal(await recent.getByRole('columnheader', {name:'Line', exact:true}).count(), 1);
    assert.match(await recent.getByRole('link', {name:/Download WAV/}).getAttribute('href'), /synthetic-1\/audio\?token=voice-token&download=true$/);
    const recentCart = recent.locator('.cart-toggle');
    await recentCart.click();
    await recent.locator('.cart-toggle[aria-pressed="true"]').waitFor();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('panopticon.cart.v1')).map(({snapshot,clip_id,steam_id})=>({snapshot,clip_id,steam_id}))), [{snapshot:'1',clip_id:'synthetic-1',steam_id:'76561198000000002'}]);
    await recentCart.click();
    await recent.locator('.cart-toggle[aria-pressed="false"]').waitFor();
    await recent.getByRole('button', {name:'Recording details'}).click();
    assert.match(await recent.getByRole('link', {name:'Show in Screenplay'}).getAttribute('href'), /clipId=synthetic-1/);
    await recent.getByRole('button', {name:'Next page'}).click();
    await recent.getByRole('link', {name:/Download WAV/}).waitFor();
    await page.waitForFunction(() => document.querySelector('.line-table a[download]')?.getAttribute('href')?.includes('synthetic-second'));
    const request = await page.evaluate(() => window.recentRequests.at(-1));
    assert.match(request, /cursor=next-cursor/); assert.match(request, /token=synthetic-test-token/);
    assert.match(request, /steamId=76561198000000002/);
    await recent.getByRole('button', {name:'Previous', exact:true}).click();
    await page.waitForFunction(() => document.querySelector('.line-table a[download]')?.getAttribute('href')?.includes('synthetic-1'));
    await page
      .getByRole("button", { name: /^echo, 2 occurrences;/ })
      .click();
    await page.locator(".speaker-occurrences li").last().waitFor();
    assert.equal(await page.locator(".speaker-occurrences li").count(), 2);
    const occurrenceCart = page.locator(".speaker-occurrences .cart-toggle");
    assert.equal(await occurrenceCart.count(), 2);
    await occurrenceCart.first().click();
    await page.locator('.speaker-occurrences .cart-toggle[aria-pressed="true"]').first().waitFor();
    assert.equal(
      await page.locator('.speaker-occurrences .cart-toggle[aria-pressed="true"]').count(),
      2,
      "repeated occurrences share one original recording Cart entry",
    );
    assert.deepEqual(
      await page.evaluate(() =>
        JSON.parse(localStorage.getItem("panopticon.cart.v1")).map(
          ({ snapshot, clip_id }) => ({ snapshot, clip_id }),
        ),
      ),
      [{ snapshot: "1", clip_id: "synthetic-1" }],
    );
    await occurrenceCart.last().click();
    await page.locator('.speaker-occurrences .cart-toggle[aria-pressed="false"]').first().waitFor();
    assert.equal(await page.locator(".is-occurrence").count(), 2);
    assert.equal(await page.locator(".screenplay-paper .screenplay-voice").count(), 2);
    assert.doesNotMatch(await page.locator(".screenplay-paper").innerText(), /preceding cue|featured actor/i);
    const sideDialogue = page.locator(".screenplay-paper .screenplay-voice .screenplay-dialogue").first();
    await sideDialogue.hover();
    assert.equal(await sideDialogue.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(238, 229, 201)", "actor sides share paragraph hover");
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
      "profile no overflow",
    );
    if (process.env.TRANSCRIPT_SCREENSHOTS === "1")
      await page.screenshot({
        path: `.profile-check-${viewport.width}.png`,
        fullPage: true,
      });
    assert.deepEqual(errors, []);
    console.log(
      `Chrome ${viewport.width}px: selection across lines, exact request, blob equality, Space range, seek, stable estimated scenes/provenance, metadata, duplicate instances, sides and no overflow passed`,
    );
    await page.close();
  }
  const lookup = await browser.newPage();
  await lookup.goto(`${testBase}/transcript-test.html?mememelder=1`);
  await lookup.getByRole("alert").filter({ hasText: "Couldn’t load speakers. Try again." }).waitFor();
  await lookup.getByRole("button", { name: "Try again", exact: true }).click();
  await lookup.getByRole("button", { name: /Synthetic speaker 2/ }).waitFor();
  await lookup.close();
  const retry = await browser.newPage();
  await retry.goto(`${testBase}/transcript-test.html?fail=1`);
  await retry.getByRole("alert").filter({ hasText: "Couldn’t load this transcript. Try again." }).waitFor();
  await retry.getByRole("button", { name: "Try again", exact: true }).click();
  await retry.locator(".screenplay-paper").waitFor();
  await retry.close();
  const large = await browser.newPage();
  await large.goto(`${testBase}/transcript-test.html?large=1`);
  await large.getByRole("combobox", { name: "Selection", exact: true }).selectOption("words");
  await large.locator("[data-word-key]").last().waitFor();
  assert.equal(await large.locator(".screenplay-voice").count(), 100);
  assert.equal(await large.locator("[data-word-key]").count(), 10000);
  assert.equal(await large.locator('[data-word-key][tabindex="0"]').count(), 100, "one word Tab stop per spoken line at scale");
  console.log("100-line keyboard aggregate", await large.locator('a[href]:not([tabindex="-1"]),button:not([disabled]):not([tabindex="-1"]),input,select,[tabindex="0"]').count());
  await large.getByRole("link", { name: "Next page", exact: true }).click();
  await large.locator('[data-word-key="large-100:0"]').waitFor();
  assert.equal(
    await large.locator("[data-word-key]").count(),
    10000,
    "50k-word transcript only mounts one bounded page",
  );
  await large.goBack();
  await large.locator('[data-word-key="large-0:0"]').waitFor();
  await large.goForward();
  await large.locator('[data-word-key="large-100:0"]').waitFor();
  console.log(
    "Chrome 50,000-word fixture: bounded pages and back/forward passed",
  );
  await large.close();
  const print = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  await print.emulateMedia({ media: "print" });
  await print.goto(`${testBase}/transcript-test.html`);
  await print.locator(".screenplay-paper").waitFor();
  assert.equal(await print.locator(".screenplay-line-tools").count(), 0);
  const geometry = await print.evaluate(() => {
    const paper = getComputedStyle(document.querySelector(".screenplay-paper"));
    const dialogue = getComputedStyle(
      document.querySelector(".screenplay-dialogue"),
    );
    const cue = getComputedStyle(
      document.querySelector(".screenplay-character"),
    );
    return {
      paper: paper.width,
      left: paper.paddingLeft,
      right: paper.paddingRight,
      font: paper.fontSize,
      line: paper.lineHeight,
      background: paper.backgroundColor,
      ink: paper.color,
      dialogue: dialogue.marginLeft,
      width: dialogue.maxWidth,
      cue: cue.marginLeft,
    };
  });
  assert.deepEqual(geometry, {
    paper: "816px",
    left: "144px",
    right: "96px",
    font: "16px",
    line: "16px",
    background: "rgb(255, 255, 255)",
    ink: "rgb(0, 0, 0)",
    dialogue: "96px",
    width: "336px",
    cue: "211.2px",
  });
  if (process.env.TRANSCRIPT_SCREENSHOTS === "1")
    await print.screenshot({
      path: ".screenplay-print-check.png",
      fullPage: true,
    });
  await print.close();
  console.log(
    "Chrome print: Letter/Courier/dialogue/cue physical geometry and black ink passed",
  );
} finally {
  await browser.close();
}
