/* global window, Worker, addEventListener, MutationObserver, document */
// Run on loopback with the Playwright Chromium installation.
import { chromium } from '@playwright/test';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../lib/server.js';
import { TerminalClient } from '../lib/terminal-client.js';
import { generateKey, keyToBase64Url } from '../lib/crypto-utils.js';

const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-measure-'));
const source = path.join(directory, 'fixture.bin');
const mib = 64;
await writeFile(source, Buffer.alloc(mib * 1024 ** 2, 37));
const relay = await createServer({ host: '127.0.0.1' });
const browser = await chromium.launch();
async function run(fallback, direction) {
  const key = generateKey();
  const base = '127.0.0.1:' + relay.address.port;
  const client = new TerminalClient({ url: 'ws://' + base + '/ws/measure', key, directory });
  const page = await browser.newPage();
  try {
    const profile = process.argv.includes('--profile');
    let diskMs = 0, diskWrites = 0, peakQueue = 0, pauses = 0;
    const unobserve = [];
    if (profile) {
      client.on('progress', event => {
        peakQueue = Math.max(peakQueue, client.queuedBytes);
        const file = client.incoming.get(event.id)?.file;
        if (!file || file.profiled) return;
        file.profiled = true;
        const write = file.writeFile.bind(file);
        file.writeFile = async data => {
          const start = performance.now();
          try { return await write(data); }
          finally { diskMs += performance.now() - start; diskWrites++; }
        };
      });
      const observe = ws => {
        const pause = ws.pause.bind(ws);
        ws.pause = () => { pauses++; pause(); };
        const send = ws.send.bind(ws);
        ws.send = (data, ...args) => {
          if (typeof data === 'string' && data.includes('"paused":true')) pauses++;
          return send(data, ...args);
        };
      };
      relay.wss.on('connection', observe);
      unobserve.push(() => relay.wss.off('connection', observe));
      await page.addInitScript(() => {
        const profile = window.transferProfile = { readMs: 0, aesMs: 0, workerMs: 0, paints: 0 };
        function time(object, method, field) {
          const original = object[method];
          object[method] = async function (...args) {
            const start = performance.now();
            try { return await original.apply(this, args); }
            finally { profile[field] += performance.now() - start; }
          };
        }
        time(Blob.prototype, 'arrayBuffer', 'readMs');
        for (const name of ['encrypt', 'decrypt']) time(SubtleCrypto.prototype, name, 'aesMs');
        const starts = new WeakMap();
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (data, ...args) {
          if (!starts.has(this)) {
            const queue = [];
            starts.set(this, queue);
            this.addEventListener('message', () => {
              const job = queue.shift();
              if (job && job.operation !== 'hash') profile.workerMs += performance.now() - job.start;
            });
          }
          if (!data.key) starts.get(this).push({ start: performance.now(), operation: data.operation });
          return post.call(this, data, ...args);
        };
        addEventListener('DOMContentLoaded', () => {
          new MutationObserver(changes => { profile.paints += changes.length; })
            .observe(document.querySelector('#transfers'), { subtree: true, attributes: true, attributeFilter: ['style'] });
        });
      });
    }
    if (fallback) await page.addInitScript(() => Object.defineProperty(crypto, 'subtle', { value: undefined }));
    await page.goto('http://' + base + '/r/measure#key=' + keyToBase64Url(key));
    await page.locator('#peerCount').filter({ hasText: 'device' }).waitFor();
    const started = performance.now();
    const finished = direction === 'upload' ? once(client, 'saved') : page.waitForEvent('download').then(d => d.path());
    const send = direction === 'upload' ? page.locator('#fileInput').setInputFiles(source) : client.sendFile(source);
    await Promise.all([send, finished]);
    const seconds = (performance.now() - started) / 1000;
    console.log(fallback ? 'JS AES-GCM' : 'WebCrypto', direction, seconds.toFixed(3), 's', (mib / seconds).toFixed(1), 'MiB/s');
    if (profile) console.log({ ...await page.evaluate(() => window.transferProfile), diskWrites, diskMs, peakQueue, pauses });
    unobserve.forEach(fn => fn());
  } finally { await page.close(); await client.close(); }
}
try {
  for (const fallback of [false, true]) for (const direction of ['upload', 'download']) await run(fallback, direction);
} finally { await browser.close(); await relay.close(); await rm(directory, { recursive: true }); }
