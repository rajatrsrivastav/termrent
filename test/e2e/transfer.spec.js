import { test, expect } from '@playwright/test';
import { createServer } from '../../lib/server.js';
import { generateKey, keyToBase64Url, encryptChunk } from '../../lib/crypto-utils.js';
import { WebSocket } from 'ws';
import { once } from 'node:events';
import { startTerminalUI } from '../../lib/terminal-ui.js';
import { terminal } from '../ui-helpers.js';
import { TerminalClient } from '../../lib/terminal-client.js';
import os from 'node:os';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { mkdtemp, writeFile, open, rm, readFile, mkdir, readdir } from 'node:fs/promises';
let server, base;
test.beforeAll(async () => {
  server = await createServer({ host: '127.0.0.1' });
  base = `http://127.0.0.1:${server.address.port}`;
});
test.afterAll(async () => { await server?.close(); });

for (const fallback of [false, true]) {
  test(`bidirectional exact downloads, empty files, safe filenames; fallback=${fallback}`, async ({ browser }) => {
    const context = await browser.newContext({ acceptDownloads: true });
    if (fallback) await context.addInitScript(() => Object.defineProperty(window.crypto, 'subtle', { value: undefined }));
    const pages = [await context.newPage(), await context.newPage()];
    const errors = [];
    context.on('weberror', e => errors.push(e.error().message));
    await context.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
    const key = keyToBase64Url(generateKey());
    await Promise.all(pages.map(p => p.goto(`${base}/r/testroom#key=${key}`)));
    for (const p of pages) { await expect(p.locator('#peerCount')).toHaveText('1 device'); expect(p.url()).not.toContain('#'); }
    await expect(pages[0].locator('.log-entry')).toHaveCount(2);
    await expect(pages[0].locator('#logEntries')).toContainText(fallback ? 'JavaScript AES-GCM' : 'WebCrypto AES-GCM');
    for (const [from, to, payload, name] of [
      [pages[0], pages[1], Buffer.alloc(800000, 123), '<img src=x onerror=alert(1)>.bin'],
      [pages[1], pages[0], Buffer.from('reverse transfer'), 'reverse.txt'],
      [pages[0], pages[1], Buffer.alloc(0), 'empty.txt'],
    ]) {
      const download = to.waitForEvent('download');
      await from.locator('#fileInput').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: payload });
      const file = await download;
      expect(await readFile(await file.path())).toEqual(payload);
      await expect(to.locator('.transfer-name').first()).toHaveText(name);
      expect(await to.locator('.transfer-name img').count()).toBe(0);
    }
    expect(errors).toEqual([]);
    await context.close();
  });
}

test('invalid keys, no peers, wrong key and incomplete files fail visibly', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(base + '/r/errors#key=bad');
  await expect(page.locator('#errorText')).toContainText('Invalid encryption key');
  const key = generateKey();
  await page.goto(base + '/r/errors#key=' + keyToBase64Url(key));
  await expect(page.locator('#peerCount')).toHaveText('1 device');
  await page.locator('#fileInput').setInputFiles({ name: 'alone.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
  await expect(page.locator('#errorText')).toContainText('Connect another terminal session');
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws/errors');
  await once(ws, 'open');
  const control = (msg, secret = key) => ws.send(encryptChunk(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(msg))]), secret));
  control({ type: 'file_offer', transferId: '0123456789abcdef', fileName: 'incomplete', fileSize: 3, totalChunks: 1 });
  control({ type: 'file_done', transferId: '0123456789abcdef' });
  await expect(page.locator('#errorText')).toContainText('Incomplete file');
  control({ type: 'file_offer' }, generateKey());
  await expect(page.locator('#errorText')).toContainText('Could not receive transfer');
  await expect(page.locator('#errorText')).not.toContainText('Incomplete file');
  ws.close();
  await context.close();
});


test('concurrent senders retain ordering and finish when another peer disconnects', async ({ browser }) => {
  const context = await browser.newContext({ acceptDownloads: true });
  const pages = [await context.newPage(), await context.newPage(), await context.newPage()];
  const key = generateKey();
  await Promise.all(pages.map(page => page.goto(base + '/r/concurrent#key=' + keyToBase64Url(key))));
  for (const page of pages) await expect(page.locator('#peerCount')).toHaveText('1 device');
  const files = [{ name: 'first.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(900000, 17) },
    { name: 'second.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(700000, 83) }];
  const downloads = [];
  pages[2].on('download', download => downloads.push(download));
  await Promise.all(files.map((file, i) => pages[i].locator('#fileInput').setInputFiles(file)));
  await expect.poll(() => downloads.length).toBe(2);
  for (const download of downloads) {
    expect(await readFile(await download.path())).toEqual(files.find(file => file.name === download.suggestedFilename()).buffer);
  }
  const survivor = new WebSocket(base.replace('http', 'ws') + '/ws/concurrent');
  await once(survivor, 'open');
  const peer = new WebSocket(base.replace('http', 'ws') + '/ws/concurrent');
  await once(peer, 'open');
  const sendControl = (socket, msg) => socket.send(encryptChunk(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(msg))]), key));
  const survivingId = 'fedcba9876543210';
  try {
    sendControl(survivor, { type: 'file_offer', transferId: survivingId, fileName: 'surviving.bin', fileSize: 1, totalChunks: 1 });
    await expect(pages[2].locator('.transfer-name').first()).toHaveText('surviving.bin');
    sendControl(peer, { type: 'file_offer', transferId: 'abcdef0123456789', fileName: 'interrupted.bin', fileSize: 100, totalChunks: 1 });
    await expect(pages[2].locator('.transfer-name').first()).toHaveText('interrupted.bin');
    peer.close();
    await expect(pages[2].locator('.transfer-status').first()).toContainText('disconnected');
    const download = pages[2].waitForEvent('download');
    survivor.send(encryptChunk(Buffer.concat([Buffer.from([1]), Buffer.from(survivingId), Buffer.alloc(4), Buffer.from('x')]), key));
    sendControl(survivor, { type: 'file_done', transferId: survivingId });
    expect(await readFile(await (await download).path(), 'utf8')).toBe('x');
  } finally {
    peer.close();
    survivor.close();
  }
  await context.close();
});

for (const fallback of [false, true]) {
  test(`native terminal and mobile browser exchange exact files; fallback=${fallback}`, async ({ browser }) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-browser-'));
    const context = await browser.newContext({ acceptDownloads: true });
    const key = generateKey();
    const client = new TerminalClient({ url: base.replace('http', 'ws') + '/ws/mobile', key, directory });
    try {
      await once(client.ws, 'open');
      if (fallback) await context.addInitScript(() => Object.defineProperty(window.crypto, 'subtle', { value: undefined }));
      const page = await context.newPage();
      await page.goto(base + '/r/mobile#key=' + keyToBase64Url(key));
      await expect(page.locator('#peerCount')).toHaveText('1 device');
      await expect.poll(() => client.peers).toBe(2);
      const source = path.join(directory, 'desktop.bin');
      const payload = Buffer.alloc(700000, 91);
      await writeFile(source, payload);
      const download = page.waitForEvent('download');
      await client.sendFile(source);
      expect(await readFile(await (await download).path())).toEqual(payload);
      const saved = once(client, 'saved');
      await page.getByLabel('Quick send').check();
      await page.locator('#fileInput').setInputFiles({ name: 'mobile.bin', mimeType: 'application/octet-stream', buffer: payload });
      expect(await readFile((await saved)[0])).toEqual(payload);
      await expect(page.locator('#logEntries')).toContainText('File check 0.00 s');
    } finally {
      await client.close();
      await context.close();
      await rm(directory, { recursive: true });
    }
  });
}

test('large browser transfer keeps the saved bytes and manual download link', async ({ browser }) => {
  test.setTimeout(120000);
  const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-large-'));
  const context = await browser.newContext({ acceptDownloads: true });
  const source = path.join(directory, 'large.bin');
  async function digest(file) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  }
  try {
    const file = await open(source, 'wx');
    try {
      for (let batch = 0; batch < 64; batch++) {
        await file.write(Buffer.from([batch + 1]), 0, 1, batch * 2 * 1024 * 1024);
      }
      await file.write(Buffer.from('final byte marker'), 0, 17, 128 * 1024 * 1024);
    } finally { await file.close(); }
    const [sender, receiver] = await Promise.all([context.newPage(), context.newPage()]);
    const url = base + '/r/large-browser#key=' + keyToBase64Url(generateKey());
    await Promise.all([sender.goto(url), receiver.goto(url)]);
    for (const page of [sender, receiver]) await expect(page.locator('#peerCount')).toHaveText('1 device');
    const download = receiver.waitForEvent('download', { timeout: 110000 });
    await sender.locator('#fileInput').setInputFiles(source);
    const result = await Promise.race([download, ...[sender, receiver].map(async page => {
      await page.locator('#errorBanner.visible').waitFor({ timeout: 110000 });
      throw new Error(await page.locator('#errorText').textContent());
    })]);
    expect(await digest(await result.path())).toBe(await digest(source));
    await expect(receiver.getByRole('link', { name: 'Click to Save' })).toBeVisible();
  } finally {
    await context.close();
    await rm(directory, { recursive: true });
  }
});

test('a large offer exceeding restricted storage leaves another transfer intact', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
  const key = generateKey();
  await page.goto(base + '/r/storage#key=' + keyToBase64Url(key));
  await expect(page.locator('#peerCount')).toHaveText('1 device');
  const peer = new WebSocket(base.replace('http', 'ws') + '/ws/storage');
  await once(peer, 'open');
  const send = packet => peer.send(encryptChunk(packet, key));
  const control = msg => send(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(msg))]));
  const offer = (transferId, fileName, fileSize) => control({ type: 'file_offer', transferId,
    fileName, fileSize, totalChunks: Math.ceil(fileSize / (256 * 1024)) });
  try {
    const good = '0123456789abcdef';
    const rejected = 'fedcba9876543210';
    offer(good, 'ok.txt', 1);
    offer(rejected, 'large.txt', 257 * 1024 * 1024);
    await expect(page.locator('#errorText')).toContainText('256 MiB');
    const chunk = (id, value) => send(Buffer.concat([Buffer.from([1]), Buffer.from(id), Buffer.alloc(4), Buffer.from(value)]));
    chunk(rejected, 'x');
    chunk(good, 'y');
    const download = page.waitForEvent('download');
    control({ type: 'file_done', transferId: good });
    expect(await readFile(await (await download).path(), 'utf8')).toBe('y');
    await expect(page.locator('#errorText')).toContainText('256 MiB');
  } finally { peer.close(); }
});

for (const scenario of ['upload', 'download', 'expired']) {
  test(`same-tab reload during ${scenario} preserves verified bytes`, async ({ page }) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-reload-'));
    const source = path.join(directory, 'source.bin');
    const key = generateKey();
    const client = new TerminalClient({ url: base.replace('http', 'ws') + '/ws/reload', key, directory,
      resumeWindow: scenario === 'expired' ? 500 : 60000 });
    const bytes = Buffer.alloc(32 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 4096) bytes.writeUInt32LE(i, i);
    const hash = data => createHash('sha256').update(data).digest('hex');
    const downloads = [], saved = [], resumed = [], urls = [];
    let largestWrite = 0;
    client.on('progress', item => { if (item.direction === 'receive') largestWrite = Math.max(largestWrite, item.bytes); });
    page.on('request', req => urls.push(req.url().split('#')[0]));
    page.on('websocket', socket => urls.push(socket.url()));
    page.on('download', d => downloads.push(d));
    client.on('saved', name => saved.push(name));
    client.on('status', status => { if (status.startsWith('Resuming from')) resumed.push(status); });
    try {
      await writeFile(source, bytes);
      await page.addInitScript(direction => {
        if (sessionStorage.getItem('interrupted')) return;
        if (direction === 'download') {
          const put = Storage.prototype.setItem;
          Storage.prototype.setItem = function (name, value) {
            put.call(this, name, value);
            if (!this.getItem('interrupted') && name.endsWith(':downloads') && value.includes('source.bin')) {
              // The second metadata write follows the first committed IDB batch.
              if (this.getItem('offered')) {
                put.call(this, 'interrupted', 'yes');
                location.reload();
              } else put.call(this, 'offered', 'yes');
            }
          };
        } else {
          let sent = 0;
          const send = WebSocket.prototype.send;
          WebSocket.prototype.send = function (data) {
            send.call(this, data);
            if (typeof data === 'string') return;
            sent += data.byteLength;
            if (sent > 8 * 1024 ** 2 && !sessionStorage.getItem('interrupted')) {
              sessionStorage.setItem('interrupted', 'yes');
              location.reload();
            }
          };
        }
      }, scenario);
      if (scenario === 'expired') {
        let loads = 0;
        await page.route('**/app.js', async route => {
          if (loads++ > 0) await expect.poll(() => client.incoming.size).toBe(0);
          await route.continue();
        });
      }
      await page.goto(base + '/r/reload#key=' + keyToBase64Url(key));
      await expect.poll(() => client.peers).toBe(2);
      if (scenario === 'download') {
        // Pace the local producer so a reload lands mid-file even on fast loopback.
        const send = client.ws.send.bind(client.ws);
        client.ws.send = (packet, options, flushed) => send(packet, options, flushed && (err => setTimeout(flushed, 8, err)));
        const sending = client.sendFile(source);
        sending.catch(() => {});
        await expect.poll(async () => downloads.length || await page.locator('.transfer-status').allTextContents().catch(() => []), { timeout: 15000 }).toBe(1);
        expect(hash(await readFile(await downloads[0].path()))).toBe(hash(bytes));
        await sending;
      } else {
        await page.locator('#fileInput').setInputFiles(source);
        await expect(page.locator('#resumeActions')).toContainText('Select the same file to resume.');
        await expect(page.locator('#statusText')).toHaveText('Connected');
        const state = [...client.incoming.values()][0];
        expect(largestWrite).toBeGreaterThan(0);
        if (scenario === 'expired') {
          expect(state).toBeUndefined();
          await page.locator('#fileInput').setInputFiles(source);
          await expect(page.getByRole('button', { name: 'Restart' })).toBeVisible();
          expect(saved).toHaveLength(0);
          await expect.poll(() => readdir(directory)).toEqual(['source.bin']);
          return;
        }
        const wrong = Buffer.from(bytes);
        wrong[wrong.length - 1] ^= 1;
        await page.locator('#fileInput').setInputFiles({ name: 'source.bin', mimeType: 'application/octet-stream', buffer: wrong });
        await expect(page.locator('#errorText')).toContainText('Different file');
        const offset = state.bytes;
        await page.locator('#fileInput').setInputFiles(source);
        await expect.poll(() => saved.length).toBe(1);
        expect(hash(await readFile(saved[0]))).toBe(hash(bytes));
        expect(resumed[0]).toContain('from ' + offset + ' of');
      }
      expect(await readdir(directory)).toEqual(scenario === 'upload' ? ['source.bin', 'source.bin.1'] : ['source.bin']);
      expect(urls.every(url => !url.includes(keyToBase64Url(key)))).toBe(true);
      expect(await page.evaluate(() => localStorage.length)).toBe(0);
      expect(resumed).toHaveLength(1);
      expect(resumed[0]).toMatch(/from [1-9]\d* of/);
      await page.getByRole('button', { name: 'Leave room' }).click();
      await expect(page.locator('#errorText')).toContainText('No key');
      expect(await page.evaluate(() => Object.keys(sessionStorage).filter(k => k.startsWith('termrent:')))).toEqual([]);
    } finally { await client.close(); await rm(directory, { recursive: true }); }
  });
}

test('keyboard-only terminal saves a paired phone upload in Downloads', async ({ page }) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'termrent-navigation-'));
  const directory = path.join(home, 'Downloads');
  await mkdir(directory);
  const key = generateKey();
  const client = new TerminalClient({ url: base.replace('http', 'ws') + '/ws/guided', key, directory: home });
  const ui = terminal({ columns: 38, rows: 16 });
  const shareUrl = base + '/r/guided#key=' + keyToBase64Url(key);
  const dispose = startTerminalUI(client, { ...ui, home, noQr: true, shareUrl, shutdown() {} });
  try {
    ui.press('down'); ui.press('return');
    for (let i = 0; i < 8 && !/> \d\. Downloads/.test(ui.screen()); i++) ui.press('down');
    expect(ui.screen()).toMatch(/> \d\. Downloads/);
    ui.press('return');
    await expect.poll(() => client.directory).toBe(directory);
    ui.press('return');
    expect(ui.screen().replaceAll('\n', '')).toContain(shareUrl);
    await page.goto(shareUrl);
    await expect.poll(() => client.peers).toBe(2);
    const saved = once(client, 'saved');
    await page.locator('#fileInput').setInputFiles({ name: 'picture.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    const [filename] = await saved;
    expect(filename).toBe(path.join(directory, 'picture.txt'));
    expect(await readFile(filename, 'utf8')).toBe('hello');
    expect(ui.screen()).toContain('Receiving files');
    expect(ui.screen()).not.toContain('Browse folders');
  } finally { dispose(); await client.close(); await rm(home, { recursive: true }); }
});

test('picking a file shows preparation and finishes when encryption workers never answer', async ({ browser, browserName }) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-picker-'));
  const key = generateKey();
  const client = new TerminalClient({ url: base.replace('http', 'ws') + '/ws/picker', key, directory });
  const ui = terminal();
  const dispose = startTerminalUI(client, { ...ui, shutdown() {}, noQr: true });
  ui.press('3');
  const lanBrowser = browserName === 'chromium' ? await browser.browserType().launch({
    args: ['--host-resolver-rules=MAP phone.test 127.0.0.1', '--no-proxy-server'],
  }) : null;
  const context = await (lanBrowser || browser).newContext();
  try {
    await context.addInitScript(() => {
      if (isSecureContext) Object.defineProperty(crypto, 'subtle', { value: undefined });
      window.Worker = class {
        postMessage(data, transfer) {
          if (transfer?.length) structuredClone(data, { transfer });
        }
        terminate() {}
      };
    });
    const page = await context.newPage();
    const origin = lanBrowser ? base.replace('127.0.0.1', 'phone.test') : base;
    await page.goto(origin + '/r/picker#key=' + keyToBase64Url(key));
    if (lanBrowser) expect(await page.evaluate(() => isSecureContext)).toBe(false);
    await expect.poll(() => client.peers).toBe(2);
    const payload = Buffer.alloc(900000, 83);
    const saved = once(client, 'saved');
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#fileInput').click();
    await (await chooser).setFiles({ name: 'picked.bin', mimeType: 'application/octet-stream', buffer: payload });
    await expect(page.locator('#logEntries')).toContainText('Selected picked.bin');
    await expect.poll(() => ui.screen()).toContain('Sender is checking picked.bin');
    expect(await readFile((await saved)[0])).toEqual(payload);
    await expect(page.locator('#logEntries')).toContainText('picked.bin sent to relay');
    await expect(page.locator('#logEntries')).toContainText(/Receiver confirmed picked\.bin · [\d.]+ MiB\/s over [\d.]+ s/);
    expect(ui.screen()).toContain('Saved:');
  } finally {
    dispose();
    await context.close();
    await lanBrowser?.close();
    await client.close();
    await rm(directory, { recursive: true });
  }
});
