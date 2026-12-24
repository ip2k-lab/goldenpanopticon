// Opt-in real Chrome acceptance: npm run build --prefix ../web; npx tsx test/cart-browser.mts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import staticFiles from '@fastify/static';
import { buildServer } from '../src/server.js';
import { memoryMedia, sha256 } from './media-fixture.js';
const repo = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const scratch = await mkdtemp(join(repo, 'apps/api/test/cart-browser-'));
const rows = Array.from({ length: 3 }, (_, i) => ({
  clip_id: `synthetic_${i}`,
  speaker_name: 'Synthetic Player',
  steam_id: null,
  recorded_at: null,
  round_time_ms: 1000,
  transcript: ['Synthetic hello world', 'Synthetic second recording', 'Added during preparation'][
    i
  ]!,
  audio_path: 'synthetic.wav',
  duration_ms: 1000,
  audio_bytes: 48,
  audio_sha256: sha256(Buffer.alloc(48)),
  demo_id: 'synthetic',
  map: 'cp_synthetic',
  round_number: 1,
  demo_time_ms: i * 1000,
  identity_state: 'unknown',
  quality: 'synthetic',
}));
const select = (ids?: string[]) => rows.filter((r) => !ids || ids.includes(r.clip_id));
const media = memoryMedia([Buffer.alloc(48)]);
const app = buildServer(
  {
    policy: async () => '0',
    snapshot: async (id) =>
      id === '9'
        ? undefined
        : {
            snapshot_id: id ?? '1',
            expires_at: new Date(Date.now() + 3600000).toISOString(),
          },
    search: async (_s, _f, a, l, ids) => {
      if (ids) await new Promise((r) => setTimeout(r, 100));
      return select(ids)
        .filter((r) => r.clip_id > a)
        .slice(0, l);
    },
    summary: async (_s, _f, ids) => ({
      count: select(ids).length,
      bytes: select(ids).length * 48,
    }),
  },
  media,
  'synthetic-browser-test-secret-32-characters',
);
if (process.env.CART_ARRIVAL_FILE) {
  const cue = await readFile(process.env.CART_ARRIVAL_FILE);
  app.get('/cart/cart-arrival.webm', async (_req, reply) => reply.type('video/webm').send(cue));
}
if (process.env.CART_FILM_FILE) {
  const film = await readFile(process.env.CART_FILM_FILE);
  app.get('/cart/pyro-comic-flight.webm', async (_req, reply) => reply.type('video/webm').send(film));
}
app.register(staticFiles, { root: join(repo, 'apps/web/dist') });
let chrome: ReturnType<typeof spawn> | undefined;
const sockets: WebSocket[] = [];
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => Promise<unknown>) {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await pause(50);
  }
  throw new Error('Browser condition timed out');
}
try {
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  await mkdir(join(scratch, 'downloads'));
  chrome = spawn(
    process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    [
      '--headless',
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${scratch}/chrome`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let port = '';
  await until(async () => {
    try {
      port = (await readFile(join(scratch, 'chrome/DevToolsActivePort'), 'utf8')).split('\n')[0]!;
      return !!port;
    } catch {
      return false;
    }
  });
  const endpoint = `http://127.0.0.1:${port}`;
  async function connect(url: string) {
    const ws = new WebSocket(url);
    sockets.push(ws);
    await new Promise<void>((r, j) => {
      ws.onopen = () => r();
      ws.onerror = j;
    });
    let seq = 0;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
    ws.onmessage = (e) => {
      const x = JSON.parse(String(e.data));
      if (x.id) {
        const p = pending.get(x.id)!;
        pending.delete(x.id);
        x.error ? p.reject(x.error) : p.resolve(x.result);
      }
    };
    const send = (method: string, params: unknown = {}) =>
      new Promise<any>((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async (expression: string, userGesture = false) => {
      const x = await send('Runtime.evaluate', {
        expression,
        userGesture,
        awaitPromise: true,
        returnByValue: true,
      });
      if (x.exceptionDetails) throw new Error(JSON.stringify(x.exceptionDetails));
      return x.result.value;
    };
    return { send, evaluate };
  }
  const tabs = (await (await fetch(endpoint + '/json/list')).json()) as any[];
  const a = await connect(tabs[0].webSocketDebuggerUrl);
  // A headless macOS tab is hidden by default, which defers video loading.
  await a.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await a.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: join(scratch, 'downloads'),
  });
  await a.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await a.send('Page.navigate', { url: address + '/#archive-search' });
  await until(() => a.evaluate(`document.querySelectorAll('.cart-toggle').length===3`));
  for (const width of [320, 390, 768, 1280]) {
    await a.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 640 });
    await a.evaluate('document.fonts.ready.then(() => true)');
    const bounds = await a.evaluate(`(() => {
      const rect = sel => document.querySelector(sel).getBoundingClientRect().toJSON();
      return {title:rect('.site-title'), cart:rect('.cart-hud'), header:rect('.site-header'),
        count:rect('.cart-count'), glyph:rect('.cart-load img')};
    })()`);
    assert(bounds.cart.left > bounds.title.right && bounds.cart.right <= bounds.header.right);
    assert(bounds.cart.top < bounds.title.bottom && bounds.cart.bottom <= bounds.header.bottom);
    assert(bounds.count.left >= bounds.glyph.right && bounds.count.right < bounds.cart.right);
    if (process.env.CART_SCREENSHOT_DIR && [320,390,1280].includes(width)) {
      await mkdir(process.env.CART_SCREENSHOT_DIR, {recursive:true});
      const header = await a.send('Page.captureScreenshot', {format:'png',
        clip:{ x:0, y:0, width, height:Math.ceil(bounds.header.bottom + 55), scale:1 }});
      await writeFile(join(process.env.CART_SCREENSHOT_DIR, `hud-${width}.png`), Buffer.from(header.data, 'base64'));
    }
  }
  await a.evaluate(`window.cartFlights=0; window.cartImpacts=0; window.cartSounds=0;
    const animate=Element.prototype.animate; Element.prototype.animate=function(...args){
      if(this.matches('.cart-transfer')) {window.cartFlights++;window.launchTime=performance.now();}
      if(this.matches('.cart-hud')) {window.cartImpacts++;window.landTime=performance.now();window.impactFrames=args[0];window.impactDuration=args[1].duration;}
      return animate.apply(this,args)
    };
    const start=AudioBufferSourceNode.prototype.start; AudioBufferSourceNode.prototype.start=function(...args){
      window.cartSounds++;window.soundTime=performance.now();return start.apply(this,args)
    };
    document.querySelector('.cart-toggle').click()`, true);
  if (process.env.CART_ARRIVAL_FILE) {
    await until(() => a.evaluate('window.cartSounds===1 && document.querySelector(".cart-arrival")?.currentTime>0'));
    assert.equal(await a.evaluate('document.querySelector(".cart-arrival").videoWidth'),320);
    assert(await a.evaluate('Math.abs(window.soundTime-window.launchTime)<150'));
    console.log('Launch sound and flight start offset (ms):', await a.evaluate('Math.round(window.soundTime-window.launchTime)'));
  }
  await until(() => a.evaluate('window.cartImpacts===1 && !document.querySelector(".cart-transfer")'));
  assert.equal(await a.evaluate('window.cartFlights'),1);
  assert(await a.evaluate(`window.impactFrames.some(f=>f.transform.includes('scale(1.25)')) &&
    window.impactFrames.at(-1).transform==='rotate(0deg) scale(1)' && window.impactDuration===360`));
  const flightTime = await a.evaluate('window.landTime-window.launchTime');
  assert(flightTime >= 800 && flightTime < 1400);
  console.log('Observed flight to landing (ms):', Math.round(flightTime));
  await a.evaluate(`document.querySelector('.cart-toggle').click()`,true);
  await until(() => a.evaluate(`document.querySelector('.cart-count').textContent==='x0'`));
  assert.equal(await a.evaluate('window.cartFlights'),1);
  await a.evaluate(`document.body.style.minHeight='220vh'; window.scrollTo(0,innerHeight)`);
  await until(() => a.evaluate(`document.querySelector('.cart-panel').classList.contains('cart-docked')`));
  assert(await a.evaluate(`document.querySelector('.cart-hud').getBoundingClientRect().top>=0`));
  await a.evaluate(`scrollTo(0,0); document.body.style.minHeight=''`);
  await until(() => a.evaluate(`!document.querySelector('.cart-panel').classList.contains('cart-docked')`));
  const target = (await (
    await fetch(endpoint + '/json/new?' + encodeURIComponent(address + "/#archive-search"), {
      method: 'PUT',
    })
  ).json()) as any;
  const b = await connect(target.webSocketDebuggerUrl);
  await until(() => b.evaluate(`document.querySelectorAll('.cart-toggle').length===3`));
  await Promise.all([
    a.evaluate(`document.querySelectorAll('.cart-toggle')[0].click()`),
    b.evaluate(`document.querySelectorAll('.cart-toggle')[1].click()`),
  ]);
  await until(() =>
    a.evaluate(`JSON.parse(localStorage.getItem('panopticon.cart.v1')??'[]').length===2`),
  );
  await until(() => b.evaluate(`document.querySelector('.cart-count').textContent==='x2'`));
  await a.send('Page.reload');
  await until(() => a.evaluate(`document.querySelector('.cart-count')?.textContent==='x2'`));
  await a.evaluate(`document.querySelector('.cart-panel').open=true`);
  assert.equal(await a.evaluate("document.querySelector('.archive-footer input[type=checkbox]').checked"), false);
  const desktop = await a.send('Page.captureScreenshot', { format: 'png' });
  await a.evaluate(`document.querySelectorAll('.cart-actions button')[1].click()`, true);
  await until(() =>
    a.evaluate(
      `document.querySelectorAll('.cart-actions button')[1].textContent==='thonking…'&&document.querySelectorAll('.cart-actions button')[1].disabled`,
    ),
  );
  await b.evaluate(`document.querySelectorAll('.cart-toggle')[2].click()`);
  await until(() =>
    a.evaluate(
      `document.querySelector('[data-sonner-toast][data-type=success]')?.textContent?.match(/Download started/)`,
    ),
  );
  if (process.env.CART_FILM_FILE) {
    await until(() =>
      a.evaluate(
        `(document.querySelector('.cart-flight audio')?.readyState??0)>=2 && (document.querySelector('.cart-flight audio')?.currentTime??0)>0`,
      ),
    );
    assert.equal(await a.evaluate(`document.querySelector('.cart-flight audio').muted`), false);
    assert.equal(await a.evaluate(`document.querySelectorAll('.cart-flight video').length`), 0);
    console.log('Composite soundtrack advanced in an audio element with sound enabled; sprites supply the picture.');
  }
  assert.equal(
    await a.evaluate(`JSON.parse(localStorage.getItem('panopticon.cart.v1')??'[]')[0].clip_id`),
    'synthetic_2',
  );
  assert.equal(
    await a.evaluate(`JSON.parse(localStorage.getItem('panopticon.cart.v1')??'[]').length`),
    1,
  );
  await until(async () =>
    (await readdir(join(scratch, 'downloads'))).some((x) => x.endsWith('.zip')),
  );
  await a.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await pause(150);
  assert.equal(await a.evaluate('document.documentElement.scrollWidth'), 390);
  const rect = await a.evaluate(
    `document.querySelector('.cart-popover').getBoundingClientRect().toJSON()`,
  );
  assert(rect.left >= 0 && rect.right <= 390);
  const mobile = await a.send('Page.captureScreenshot', { format: 'png' });
  const output = process.env.CART_SCREENSHOT_DIR;
  if (output) {
    await mkdir(output, { recursive: true });
    await writeFile(join(output, 'cart-desktop.png'), Buffer.from(desktop.data, 'base64'));
    await writeFile(join(output, 'cart-mobile.png'), Buffer.from(mobile.data, 'base64'));
  }
  await a.evaluate("document.querySelector('.archive-footer input[type=checkbox]').click()");
  // A stale selection must fail without clearing the browser's entry.
  await a.evaluate(
    `localStorage.setItem('panopticon.cart.v1',JSON.stringify([{snapshot:'9',clip_id:'synthetic_0',speaker_name:'Synthetic',transcript:'Expired recording',revision:'expired'}]));location.reload()`,
  );
  await until(() => a.evaluate(`document.querySelector('.cart-count')?.textContent==='x1'`));
  assert.equal(await a.evaluate("document.querySelector('.archive-footer input[type=checkbox]').checked"), true);
  await a.evaluate(
    `document.querySelector('.cart-panel').open=true;document.querySelectorAll('.cart-actions button')[1].click()`,
  );
  await until(() =>
    a.evaluate(
      `document.querySelector('[data-sonner-toast][data-type=error]')?.textContent?.includes('retained')`,
    ),
  );
  assert.equal(
    await a.evaluate(`JSON.parse(localStorage.getItem('panopticon.cart.v1')??'[]').length`),
    1,
  );
  await a.evaluate(
    `localStorage.setItem('panopticon.cart.v1',JSON.stringify([{snapshot:'1',clip_id:'synthetic_0',speaker_name:'Synthetic',transcript:'Reduced-motion recording',revision:'reduced'}]));location.reload()`,
  );
  await until(() => a.evaluate(`!!document.querySelector('.cart-actions')`));
  await a.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await a.evaluate(
    `document.querySelector('.cart-panel').open=true;document.querySelectorAll('.cart-actions button')[1].click()`,
  );
  await until(() =>
    a.evaluate(
      `document.querySelector('[data-sonner-toast][data-type=success]')?.textContent?.match(/Download started/)`,
    ),
  );
  assert.equal(await a.evaluate(`document.querySelectorAll('.cart-flight').length`), 0);
  console.log(
    'Real Chrome Cart: two-tab independent edits, reload, delayed disabled control, complete ZIP download, new-item retention, expired failure retention, 390px fit and reduced motion passed.',
  );
} finally {
  for (const ws of sockets) ws.close();
  if (chrome && chrome.exitCode === null) {
    chrome.kill('SIGTERM');
    await new Promise((r) => chrome!.once('exit', r));
  }
  await app.close();
  await rm(scratch, { recursive: true, force: true });
}
