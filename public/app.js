
/* ═══════════════════════════════════════════════════════════════════════════
 *  termrent — Browser Client
 *
 *  Key security model:
 *  • The AES-256-GCM key is carried ONLY in the URL fragment (#key=...).
 *  • Browsers never send fragments to the server (RFC 3986 §3.5).
 *  • After import, the fragment is wiped via history.replaceState.
 *  • The server is a blind relay — it cannot decrypt anything.
 * ═══════════════════════════════════════════════════════════════════════════ */
import { CHUNK as CHUNK_SIZE, MAX_FILE, RESUME_MS } from './transfer-limits.js';

import { checkpoint, discardStage, readBatch, sweepStages } from './staging.js';

(function () {
  'use strict';

  const IV_LEN     = 12;
  const TAG_LEN    = 16;         // GCM default auth tag length (bytes)

  /* ── DOM refs ──────────────────────────────────────────────────────────── */
  const $dropzone     = document.getElementById('dropzone');
  const $fileInput    = document.getElementById('fileInput');
  const $transfers    = document.getElementById('transfers');
  const $statusDot    = document.getElementById('statusDot');
  const $statusText   = document.getElementById('statusText');
  const $peerCount    = document.getElementById('peerCount');
  const $errorBanner  = document.getElementById('errorBanner');
  const $errorText    = document.getElementById('errorText');
  const $logEntries   = document.getElementById('logEntries');

  /* ── Utility ───────────────────────────────────────────────────────────── */
  function formatBytes(b) {
    if (b === 0) return '0 B';
    const k = 1024, units = ['B','KiB','MiB','GiB','TiB','PiB'];
    const i = Math.floor(Math.log(b) / Math.log(k));
    return parseFloat((b / Math.pow(k, i)).toFixed(1)) + ' ' + units[i];
  }

  function ts() {
    return new Date().toLocaleTimeString('en-GB', { hour12: false });
  }

  function log(msg) {
    const el = document.createElement('div');
    el.className = 'log-entry';
    el.textContent = `${ts()} ${msg}`;
    $logEntries.prepend(el);
    // cap at 50
    while ($logEntries.children.length > 50) $logEntries.lastChild.remove();
  }

  function showError(msg) {
    $errorText.textContent = msg;
    $errorBanner.classList.add('visible');
  }

  function hideError() {
    $errorBanner.classList.remove('visible');
  }

  function genId() {
    return crypto.getRandomValues(new Uint8Array(8))
      .reduce((s, b) => s + b.toString(16).padStart(2, '0'), '');
  }

  /* ── Extract room ID from URL pathname ────────────────────────────────── */
  const pathMatch = window.location.pathname.match(/\/r\/([a-zA-Z0-9_-]{3,32})/);
  if (!pathMatch) {
    showError('Invalid room URL. Expected /r/<room-id>');
    throw new Error('No room ID in URL path');
  }
  const ROOM_ID = pathMatch[1];

  const prefix = 'termrent:' + ROOM_ID + ':';
  const session = {
    get(name) { try { return JSON.parse(sessionStorage.getItem(prefix + name)); } catch { return null; } },
    put(name, value) { if (left) return false; try { sessionStorage.setItem(prefix + name, JSON.stringify(value)); return true; } catch { return false; } },
    remove(name) { try { sessionStorage.removeItem(prefix + name); } catch { /* storage disabled */ } },
  };
  let left = false;
  let pending = null;
  let cancelled = false;
  let activeUpload;
  let uploadTiming;
  let offsetReply;
  let downloads = {};
  const actions = document.getElementById('resumeActions');
  function action(label, callback, parent = actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.onclick = callback;
    parent.append(button);
    return button;
  }
  function forgetDownload(id) {
    const stage = downloads[id]?.stage;
    delete downloads[id];
    session.put('downloads', downloads);
    if (stage) return discardStage(stage).catch(() => {});
  }
  async function control(msg) {
    const connection = ws;
    const bytes = new TextEncoder().encode(JSON.stringify(msg));
    const packet = new Uint8Array(1 + bytes.length);
    packet.set(bytes, 1);
    const encrypted = await encryptLocal(packet);
    if (connection?.readyState === WebSocket.OPEN) connection.send(encrypted);
  }
  function clearUpload() {
    pending = null;
    uploadTiming = null;
    session.remove('upload');
    actions.replaceChildren();
  }
  function cancelUpload() {
    cancelled = true;
    if (pending) void control({ type: 'cancel', transferId: pending.transferId, source: pending.source });
    offsetReply?.(-1);
    clearUpload();
  }
  function showPending(message) {
    actions.textContent = message + ' ';
    action('Cancel', cancelUpload);
    if (message.includes('expired') || message.includes('unavailable')) action('Restart', () => {
      cancelUpload();
      document.getElementById('fileInput').click();
    });
  }
  document.getElementById('leaveRoom').onclick = async () => {
    left = true;
    const cancellations = Object.values(downloads).map(meta => control({ type: 'cancel', transferId: meta.transferId, source: meta.source }));
    if (pending) cancellations.push(control({ type: 'cancel', transferId: pending.transferId, source: pending.source }));
    cancelled = true;
    clearUpload();
    await receiveQueue;
    await Promise.all(Object.keys(downloads).map(forgetDownload));
    session.remove('downloads');
    session.remove('key');
    await Promise.allSettled(cancellations);
    ws?.close();
    location.replace(location.pathname);
  };

  /* ══════════════════════════════════════════════════════════════════════════
   *  KEY EXTRACTION & IMPORT
   *
   *  The AES key is in the URL fragment: #key=<base64url>
   *  After importing into WebCrypto (or our offline fallback), we wipe the fragment
   *  from the URL bar so it won't appear in browser history, referrer headers, or screen shares.
   * ══════════════════════════════════════════════════════════════════════════ */
  let cryptoKey = null;
  let nobleGcm = null;
  let rawKey = null;

  async function importKeyFromFragment() {
    const previous = session.get('key');
    const hash = window.location.hash || (previous ? '#key=' + previous : ''); // e.g. "#key=abc123..."
    if (!hash || !hash.startsWith('#key=')) {
      showError('Missing encryption key in URL fragment. Cannot proceed.');
      throw new Error('No key in URL fragment');
    }

    history.replaceState(null, '', window.location.pathname + window.location.search);
    const b64url = hash.slice(5);
    if (!/^[A-Za-z0-9_-]{43}$/.test(b64url)) throw new Error('Invalid encryption key'); // strip '#key='

    // base64url → ArrayBuffer
    const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
    const pad  = (4 - (b64.length % 4)) % 4;
    const bin  = atob(b64 + '='.repeat(pad));
    if (btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== b64url) throw new Error('Invalid key encoding');
    rawKey  = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) rawKey[i] = bin.charCodeAt(i);

    if (rawKey.byteLength !== 32) {
      showError('Invalid encryption key length (expected 256 bits).');
      throw new Error(`Bad key length: ${rawKey.byteLength}`);
    }

    if (previous !== b64url) {
      downloads = session.get('downloads') || {};
      for (const id of Object.keys(downloads)) forgetDownload(id);
      session.remove('upload');
    }
    if (!session.put('key', b64url)) log('Tab storage is unavailable. Reopen the shared link after a reload.');
    pending = session.get('upload');
    downloads = session.get('downloads') || {};
    if (pending) pending.sent = false;
    if (pending) showPending(Date.now() - pending.updated > RESUME_MS ? 'Resume window expired.' : 'Select the same file to resume.');
    if (window.crypto && window.crypto.subtle) {
      // Import as a non-extractable CryptoKey
      cryptoKey = await crypto.subtle.importKey(
        'raw',
        rawKey.buffer,
        { name: 'AES-GCM', length: 256 },
        false,  // NOT extractable — defense in depth
        ['encrypt', 'decrypt']
      );
      rawKey.fill(0);
      rawKey = null;
    } else {
      try {
        const module = await import('/vendor/aes.js');
        nobleGcm = module.gcm;
      } catch (err) {
        showError('Browser lacks WebCrypto (HTTP) and fallback failed to load.');
        throw err;
      }
    }

    // Wipe the key from the URL bar immediately
    history.replaceState(null, '', window.location.pathname + window.location.search);

    log(cryptoKey ? 'Encryption ready (WebCrypto AES-GCM).' : 'Encryption ready (JavaScript AES-GCM).');
    return cryptoKey || rawKey;
  }

  /* ══════════════════════════════════════════════════════════════════════════
   *  AES-256-GCM ENCRYPT / DECRYPT
   *
   *  Wire format per chunk:
   *    [12-byte IV] [ciphertext + 16-byte auth tag appended by WebCrypto]
   *
   *  Note: WebCrypto's AES-GCM automatically appends the auth tag to the
   *  ciphertext, unlike Node's crypto which returns them separately.
   * ══════════════════════════════════════════════════════════════════════════ */

  const workers = [];
  let workerIndex = 0;
  let workersEnabled = typeof Worker !== 'undefined';
  async function workerCipher(buffer, operation, runLocally, transfer = []) {
    if (!workersEnabled) return runLocally();
    const slot = workerIndex++ % 4;
    try {
      if (!workers[slot]) {
        const worker = new Worker('/cipher-worker.js', { type: 'module' });
        const jobs = [];
        const stop = () => {
          worker.terminate();
          for (const job of jobs.splice(0)) {
            clearTimeout(job.timer);
            job.reject(new Error('Encryption worker unavailable'));
          }
        };
        worker.onerror = stop;
        worker.onmessageerror = stop;
        worker.onmessage = ({ data }) => {
          const job = jobs.shift();
          clearTimeout(job.timer);
          if (data.error) job.reject(new Error(data.error));
          else job.resolve(data);
        };
        worker.postMessage({ key: rawKey });
        workers[slot] = { worker, jobs, stop, responded: false };
      }
      const lane = workers[slot];
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(lane.stop, lane.responded ? 30000 : 3000);
        lane.jobs.push({ resolve, reject, timer });
        lane.worker.postMessage({ buffer, operation }, transfer);
      });
      lane.responded = true;
      return result;
    } catch {
      if (workersEnabled) log('Continuing with JavaScript encryption on this page.');
      workersEnabled = false;
      return runLocally();
    }
  }
  async function encryptLocal(plaintext) {
    const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
    let ciphertext;

    if (cryptoKey) {
      ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, tagLength: TAG_LEN * 8 },
        cryptoKey,
        plaintext
      );
    } else {
      const cipher = nobleGcm(rawKey, iv);
      ciphertext = cipher.encrypt(plaintext);
    }

    // Prepend IV
    const out = new Uint8Array(IV_LEN + ciphertext.byteLength);
    out.set(iv, 0);
    out.set(cryptoKey ? new Uint8Array(ciphertext) : ciphertext, IV_LEN);
    return out.buffer;
  }

  /**
   * @param {ArrayBuffer} packet — [IV (12)] [ciphertext + tag]
   * @returns {Promise<ArrayBuffer>} — decrypted plaintext
   */
  async function decryptChunk(packet) {
    const data = new Uint8Array(packet);
    if (data.byteLength < IV_LEN + TAG_LEN) {
      throw new RangeError('Encrypted packet too short');
    }
    const iv         = data.slice(0, IV_LEN);
    const ciphertext = data.slice(IV_LEN); // includes appended tag

    if (cryptoKey) {
      return crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, tagLength: TAG_LEN * 8 },
        cryptoKey,
        ciphertext
      );
    } else {
      const cipher = nobleGcm(rawKey, iv);
      const decrypted = cipher.decrypt(ciphertext);
      return decrypted.buffer;
    }
  }

  /* ══════════════════════════════════════════════════════════════════════════
   *  TRANSFER UI
   * ══════════════════════════════════════════════════════════════════════════ */

  /**
   * Create a transfer card in the UI and return update callbacks.
   * @param {'upload'|'download'} direction
   * @param {string} fileName
   * @param {number} fileSize
   * @returns {{ setProgress(pct: number): void, setStatus(text: string, cls?: string): void, el: HTMLElement }}
   */
  function createTransferCard(direction, fileName, fileSize) {
    const card = document.createElement('div');
    card.className = 'transfer-card';
    card.innerHTML = `
      <div class="transfer-header">
        <div class="transfer-icon ${direction}">${direction === 'upload' ? '↑' : '↓'}</div>
        <span class="transfer-name" title=""></span>
        <span class="transfer-size">${formatBytes(fileSize)}</span>
      </div>
      <div class="progress-wrap"><div class="progress-bar" style="width:0%"></div></div>
      <div class="transfer-status">Preparing…</div>
    `;
    card.querySelector('.transfer-name').textContent = fileName;
    card.querySelector('.transfer-name').title = fileName;
    $transfers.prepend(card);
    while ($transfers.children.length > 100) $transfers.lastChild.remove();

    const $bar    = card.querySelector('.progress-bar');
    const $status = card.querySelector('.transfer-status');

    return {
      el: card,
      setProgress(pct) {
        const clamped = Math.min(100, Math.max(0, pct));
        $bar.style.width = clamped.toFixed(1) + '%';
        if (clamped >= 100) $bar.classList.add('done');
      },
      setStatus(text, cls) {
        $status.textContent = text;
        $status.className = 'transfer-status' + (cls ? ' ' + cls : '');
      },
      setDownloadLink(url, fileName) {
        $status.className = 'transfer-status done';
        $status.textContent = '✓ Ready — ';
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        link.textContent = 'Click to Save';
        $status.appendChild(link);
      }
    };
  }

  /* ══════════════════════════════════════════════════════════════════════════
   *  WEBSOCKET CONNECTION
   * ══════════════════════════════════════════════════════════════════════════ */

  let ws = null;
  let peerCount = 0;
  let receiveQueue = Promise.resolve();
  let queuedBytes = 0;
  let queuedFrames = 0;
  const MEMORY_FILE_SIZE = 8 * 1024 * 1024;
  const BATCH_SIZE = 2 * 1024 * 1024;
  const MEMORY_BUDGET = 256 * 1024 * 1024;
  let storagePromise;
  function openStorage() {
    if (!storagePromise) storagePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open('termrent-download-staging', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('batches');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    }).catch(error => { storagePromise = null; throw error; });
    return storagePromise;
  }

  function appendBatch(levels, blob) {
    // Roll up consecutive batches so bookkeeping stays small even for very
    // large files. The highest level contains the oldest bytes.
    for (let level = 0; ; level++) {
      const group = levels[level] ??= [];
      group.push(blob);
      if (group.length < 64) return;
      blob = new Blob(group);
      levels[level] = [];
    }
  }
  // Keep browser-managed Blob handles for completed batches. Write, clone and
  // delete in one transaction so even a tab crash cannot leave a plaintext record.
  async function storeBatch(state) {
    const db = await openStorage();
    const blob = new Blob(state.parts);
    const staged = await new Promise((resolve, reject) => {
      const tx = db.transaction('batches', 'readwrite');
      const store = tx.objectStore('batches');
      store.put(blob, 'current');
      const read = store.get('current');
      store.delete('current');
      tx.oncomplete = () => resolve(read.result);
      tx.onabort = () => reject(tx.error || new Error('Storage transaction interrupted'));
    });
    appendBatch(state.batches, staged);
    state.parts = [];
    state.batchBytes = 0;
  }
  const MAX_INCOMING = 4;
  const completedDownloads = new Map();
  function releaseDownload(url) {
    const item = completedDownloads.get(url);
    if (!item) return;
    URL.revokeObjectURL(url);
    clearTimeout(item.timer);
    item.card.setStatus('Download link expired; resend if needed.');
    completedDownloads.delete(url);
  }
  function useMemory(state) {
    let reserved = state.fileSize;
    for (const other of incomingFiles.values()) {
      if (other !== state && other.memory) reserved += other.fileSize;
    }
    if (reserved > MEMORY_BUDGET) {
      throw new Error('Browser storage is unavailable. The shared memory fallback holds 256 MiB. Allow site storage, finish other downloads, or receive in the terminal.');
    }
    for (const item of completedDownloads.values()) if (item.memory) reserved += item.size;
    for (const [url, item] of completedDownloads) {
      if (reserved <= MEMORY_BUDGET) break;
      if (item.memory) {
        releaseDownload(url);
        reserved -= item.size;
      }
    }
    state.memory = true;
  }
  function clearIncoming(reason) {
    for (const state of incomingFiles.values()) state.card.setStatus(reason, 'error');
    incomingFiles.clear();
  }
  let reconnectAttempts = 0;
  const MAX_RECONNECT = 10;
  const RECONNECT_BASE_MS = 1000;

  /** In-flight incoming file state, keyed by transfer ID */
  const incomingFiles = new Map();

  function connectWS() {
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const url   = `${proto}://${window.location.host}/ws/${ROOM_ID}`;

    if (left) return;
    const connection = new WebSocket(url);
    ws = connection;
    ws.binaryType = 'arraybuffer';

    ws.addEventListener('open', () => {
      connection.send(JSON.stringify({ type: 'receive_window', bytes: 4 * 1024 * 1024 }));
      reconnectAttempts = 0;
      $statusDot.className = 'status-dot connected';
      $statusText.textContent = 'Waiting for the other device';
      hideError();
      log(`Connected to relay for room ${ROOM_ID}.`);
    });

    ws.addEventListener('close', (e) => {
      $statusDot.className = 'status-dot';
      $statusText.textContent = 'Disconnected';
      peerCount = 0;
      $peerCount.textContent = '';
      clearIncoming('Waiting for the other device');

      if (left) return;
      if (e.code === 4001) {
        showError('Room expired due to inactivity.');
        log('Room expired');
        return;
      }
      if (e.code === 4004) showError('Receiver fell behind. Reconnect and retry, or receive in the terminal.');
      if (e.code === 4003) { showError('Incompatible client protocol. Reopen the shared link.'); return; }
      if (e.code === 4002) {
        showError('Room is full.');
        log('Room full');
        return;
      }

      // Auto-reconnect with exponential backoff
      if (reconnectAttempts < MAX_RECONNECT) {
        const delay = RECONNECT_BASE_MS * Math.pow(1.5, reconnectAttempts);
        reconnectAttempts++;
        $statusText.textContent = 'Reconnecting…';
        log(`Reconnecting (attempt ${reconnectAttempts})…`);
        setTimeout(connectWS, delay);
      } else {
        showError('Unable to reconnect. Please reload the page.');
        $statusDot.className = 'status-dot error';
        log('Max reconnect attempts reached');
      }
    });

    ws.addEventListener('error', () => {
      $statusDot.className = 'status-dot error';
    });

    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'send_paused') {
            connection.uploadPaused = msg.paused === true;
            return;
          }
        } catch { /* The normal receive path reports invalid control frames. */ }
      }
      const size = typeof event.data === 'string' ? event.data.length * 2 : event.data.byteLength;
      if (queuedFrames >= 1024 || queuedBytes + size > 8 * 1024 * 1024) {
        connection.close(4003, 'Receive capacity exceeded');
        showError('Receiver overloaded; reopen the link and resend.');
        return;
      }
      queuedFrames++;
      queuedBytes += size;
      const decrypted = event.data instanceof ArrayBuffer
        ? (!cryptoKey && event.data.byteLength >= CHUNK_SIZE && typeof Worker !== 'undefined'
          ? workerCipher(event.data, 'decrypt', () => decryptChunk(event.data)) : decryptChunk(event.data)) : null;
      decrypted?.catch(() => {});
      let transferId;
      receiveQueue = receiveQueue.then(async () => {
        if (left || ws !== connection || connection.readyState !== WebSocket.OPEN) return;
        if (event.data instanceof ArrayBuffer) {
          const plaintext = new Uint8Array(await decrypted);
          if (plaintext[0] === 0) {
            const msg = JSON.parse(new TextDecoder().decode(plaintext.subarray(1)));
            if (msg.type === 'file_offer') await handleFileOffer(msg, connection);
            else if (msg.type === 'resume_offset' && pending?.transferId === msg.transferId && pending.source === msg.source) offsetReply?.(msg.offset);
            else if (msg.type === 'received' && pending?.transferId === msg.transferId && pending.source === msg.source) {
              let message = `Receiver confirmed ${pending.fileName}`;
              if (uploadTiming?.id === msg.transferId) {
                const seconds = (performance.now() - uploadTiming.started) / 1000;
                const mib = uploadTiming.bytes / 1024 ** 2;
                message += ` · ${(mib / seconds).toFixed(1)} MiB/s over ${seconds.toFixed(2)} s`;
                log(`File check ${uploadTiming.check.toFixed(2)} s · waiting for file reads/encryption ${(uploadTiming.prepare / 1000).toFixed(2)} s · waiting for socket/relay ${(uploadTiming.drain / 1000).toFixed(2)} s`);
              }
              log(message);
              offsetReply?.('complete');
              clearUpload();
            }
            else if (msg.type === 'resume_start' || msg.type === 'resume_refused') {
              const state = incomingFiles.get(msg.stream);
              if (state && state.id === msg.transferId && !state.started) {
                if (msg.type === 'resume_refused') failDownload(state, 'Source changed or resume window expired.');
                else if (msg.source === state.source && msg.offset === state.receivedBytes) state.started = true;
              }
            }
            else if (msg.type === 'cancel') {
              const state = incomingFiles.get(msg.transferId);
              if (state?.source && state.source === msg.source) failDownload(state, 'Cancelled by sender.');
              if (pending?.transferId === msg.transferId && pending.source === msg.source && peerCount === 2) {
                cancelled = true;
                clearUpload();
              }
            }
            else if (['file_preparing', 'resume_download', 'resume_upload', 'resume_offset', 'received', 'restart_request'].includes(msg.type)) { /* For another endpoint. */ }
            else if (msg.type === 'file_done') {
              transferId = msg.transferId;
              handleFileDone(msg);
            }
            else throw new Error('Unknown encrypted message');
          } else if (plaintext[0] === 1) {
            if (plaintext.length < 21) throw new Error('Malformed chunk');
            transferId = new TextDecoder().decode(plaintext.subarray(1, 17));
            await handleBinaryMessage(transferId, plaintext.subarray(1), event.data);
          } else throw new Error('Unknown packet type');
          return;
        }
        const msg = JSON.parse(event.data);
        if (msg.type === 'peer_count') {
          if (msg.count > 2 && pending) { pending.multiple = true; if (!pending.quick) session.put('upload', pending); }
          if (msg.count < peerCount) {
            if (msg.count < 2) clearIncoming('Waiting for the other device');
            else for (const state of incomingFiles.values()) {
              state.card.setStatus('Peer disconnected; waiting for remaining data.');
            }
          }
          const rejoined = peerCount < 2 && msg.count >= 2;
          peerCount = msg.count;
          $statusText.textContent = msg.count < 2 ? 'Waiting for the other device' : 'Connected';
          if (rejoined) await restoreDownloads();
          $peerCount.style.display = '';
          const devices = msg.deviceCount ?? msg.count;
          $peerCount.textContent = devices + (devices === 1 ? ' device' : ' devices');
        } else if (msg.type === 'room_expired') showError('Room expired due to inactivity.');
      }).catch((err) => {
        const state = incomingFiles.get(transferId);
        if (state) failDownload(state, err.message);
        showError('Could not receive transfer: ' + err.message);
      }).finally(() => {
        queuedFrames--;
        queuedBytes -= size;
        if (event.data instanceof ArrayBuffer && connection.readyState === WebSocket.OPEN) {
          connection.send(JSON.stringify({ type: 'receive_credit', bytes: size }));
        }
      });
    });
  }

  /* ── Handle incoming file offer ─────────────────────────────────────────── */

  async function handleFileOffer(msg, connection) {
    const { transferId, fileName, fileSize, totalChunks } = msg;
    if (!/^[a-f0-9]{16}$/.test(transferId) || typeof fileName !== 'string' ||
        fileName.length < 1 || fileName.length > 255 || !Number.isSafeInteger(fileSize) ||
        fileSize < 0 || fileSize > MAX_FILE || totalChunks !== Math.ceil(fileSize / CHUNK_SIZE) ||
        incomingFiles.has(transferId) || incomingFiles.size >= MAX_INCOMING) {
      throw new Error('Invalid file offer or four downloads already in progress');
    }
    log(`Incoming: ${fileName} (${formatBytes(fileSize)})`);

    const card = createTransferCard('download', fileName, fileSize);
    card.setStatus(`0 B of ${formatBytes(fileSize)} received`);

    const state = {
      id: transferId, source: msg.source, started: true, packets: [], batchIndex: 0,
      fileName,
      fileSize,
      totalChunks,
      receivedChunks: 0,
      receivedBytes: 0,
      updatedAt: Date.now(),
      parts: [],
      batches: [],
      batchBytes: 0,
      card,
    };
    try {
      if (fileSize <= MEMORY_FILE_SIZE) useMemory(state);
      else {
        try { await openStorage(); } catch { useMemory(state); }
      }
    } catch (error) {
      card.setStatus(error.message, 'error');
      throw error;
    }
    if (connection.readyState !== WebSocket.OPEN) {
      card.setStatus('Transfer interrupted; please resend.', 'error');
      return;
    }
    if (msg.source && !msg.restoring) {
      downloads[transferId] = { stage: genId() + genId(), transferId, fileName, fileSize, totalChunks, source: msg.source, updated: Date.now() };
      session.put('downloads', downloads);
    }
    action('Cancel', () => {
      void control({ type: 'cancel', transferId: state.id, source: state.source });
      failDownload(state, 'Cancelled.');
    }, card.el);
    incomingFiles.set(transferId, state);
    return state;
  }

  /* ── Handle binary (encrypted chunk) ────────────────────────────────────── */

  function failDownload(state, reason) {
    state.card.el.querySelector('button')?.remove();
    state.card.setStatus(reason, 'error');
    for (const [key, entry] of incomingFiles) if (entry === state) incomingFiles.delete(key);
    forgetDownload(state.id);
    action('Restart', () => {
      void control({ type: 'restart_request', transferId: state.id });
      state.card.setStatus('Restart requested. Choose the file on the sending device and send it again.');
      state.card.el.querySelector('button')?.remove();
    }, state.card.el);
  }
  async function restoreDownloads() {
    for (const meta of Object.values(downloads)) {
      if ([...incomingFiles.values()].some(state => state.id === meta.transferId)) continue;
      const state = await handleFileOffer({ ...meta, restoring: true }, ws);
      if (!state) continue;
      try {
        if (meta.unavailable) throw new Error('Browser storage unavailable.');
        if (Date.now() - meta.updated > RESUME_MS) throw new Error('Resume window expired.');
        while (true) {
          const batch = await readBatch(meta.stage, state.batchIndex);
          if (!batch) break;
          for (const packet of batch.packets) {
            const plain = new Uint8Array(await decryptChunk(packet));
            if (plain[0] !== 1 || new TextDecoder().decode(plain.subarray(1, 17)) !== batch.stream) throw new Error('Staged transfer identity changed.');
            await handleBinaryMessage(state.id, plain.subarray(1));
          }
          state.batchIndex++;
        }
        const stream = genId();
        incomingFiles.delete(state.id);
        incomingFiles.set(stream, state);
        state.started = false;
        const status = `Resuming from ${formatBytes(state.receivedBytes)} of ${formatBytes(state.fileSize)}`;
        state.card.setStatus(status);
        log(status);
        await control({ type: 'resume_download', transferId: state.id, source: state.source, stream, offset: state.receivedBytes });
      } catch (error) { failDownload(state, error.message); }
    }
  }
  async function handleBinaryMessage(transferId, view, encrypted) {
    const index = new DataView(view.buffer, view.byteOffset + 16, 4).getUint32(0);
    const state = incomingFiles.get(transferId);
    if (!state || !state.started) return; // Late join or a transfer that already failed.
    const bytes = view.subarray(20);
    const expected = Math.min(CHUNK_SIZE, state.fileSize - state.receivedBytes);
    if (index !== state.receivedChunks || state.receivedChunks >= state.totalChunks || bytes.length !== expected) {
      throw new Error('Out-of-order or invalid chunk');
    }
    if (encrypted && !state.stageUnavailable && downloads[state.id]) state.packets.push(encrypted);
    state.parts.push(bytes);
    state.batchBytes += bytes.length;
    if (state.batchBytes >= BATCH_SIZE) {
      if (!state.memory) {
        try { await storeBatch(state); } catch { useMemory(state); }
      }
      if (state.memory) {
        appendBatch(state.batches, new Blob(state.parts));
        state.parts = [];
        state.batchBytes = 0;
      }
    }
    if (incomingFiles.get(transferId) !== state) return;
    state.receivedChunks++;
    state.receivedBytes += bytes.length;
    state.updatedAt = Date.now();
    if (state.packets.length && (state.packets.length >= BATCH_SIZE / CHUNK_SIZE || state.receivedBytes === state.fileSize)) {
      const meta = downloads[state.id];
      if (meta) {
        try {
          await checkpoint(meta.stage, state.batchIndex, transferId, state.packets, Date.now() + RESUME_MS);
          state.batchIndex++;
          meta.updated = Date.now();
          session.put('downloads', downloads);
        } catch {
          meta.unavailable = true;
          session.put('downloads', downloads);
          state.stageUnavailable = true;
        }
      }
      state.packets = [];
    }
    if (state.lastPaint && performance.now() - state.lastPaint < 100 && state.receivedBytes !== state.fileSize) return;
    state.lastPaint = performance.now();
    state.card.setProgress(state.receivedBytes / state.fileSize * 100);
    state.card.setStatus(`${formatBytes(state.receivedBytes)} of ${formatBytes(state.fileSize)} received`);
  }

  /* ── Handle file_done — assemble & download ─────────────────────────────── */

  function handleFileDone(msg) {
    const state = incomingFiles.get(msg.transferId);
    if (!state?.started) return;

    if (state.receivedChunks !== state.totalChunks || state.receivedBytes !== state.fileSize) {
      throw new Error('Incomplete file');
    }
    // Assemble the file
    const blob = new Blob([...state.batches.reverse().flat(), ...state.parts]);
    const url  = URL.createObjectURL(blob);

    // Attempt auto-download
    const a    = document.createElement('a');
    a.href     = url;
    a.download = state.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();

    // Keep URL alive for 10 minutes in case user needs to click it manually
    completedDownloads.set(url, { size: blob.size, memory: state.memory, card: state.card,
      timer: setTimeout(() => releaseDownload(url), 10 * 60 * 1000) });
    while (completedDownloads.size > 1 && (completedDownloads.size > 32 || [...completedDownloads.values()].reduce((n, item) => n + item.size, 0) > 128 * 1024 * 1024)) {
      releaseDownload(completedDownloads.keys().next().value);
    }

    state.card.setProgress(100);
    // Provide a manual fallback link in the UI
    state.card.setDownloadLink(url, state.fileName);
    log(`${state.fileName} ready for download`);

    state.card.el.querySelector('button')?.remove();
    forgetDownload(state.id);
    if (state.source) void control({ type: 'received', transferId: state.id, source: state.source });
    incomingFiles.delete(msg.transferId);
  }

  /* ══════════════════════════════════════════════════════════════════════════
   *  SENDING FILES
   * ══════════════════════════════════════════════════════════════════════════ */

  async function fingerprint(file, progress) {
    const { sha256 } = await import('/hashes/sha2.js');
    // A fixed-size tree fingerprint works with bounded reads on insecure LAN origins.
    const root = sha256.create();
    const block = 2 * 1024 * 1024;
    const hashBlock = async start => {
      const slice = file.slice(start, start + block);
      const buffer = await slice.arrayBuffer();
      if (cryptoKey) return new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
      if (workersEnabled) {
        // A failed worker can reread this immutable slice after ownership transfers.
        return new Uint8Array(await workerCipher(buffer, 'hash', async () =>
          sha256(new Uint8Array(await slice.arrayBuffer())), [buffer]));
      }
      return sha256(new Uint8Array(buffer));
    };
    for (let offset = 0; offset < file.size; offset += 4 * block) {
      const jobs = [];
      for (let start = offset; start < Math.min(file.size, offset + 4 * block); start += block) jobs.push(hashBlock(start));
      for (const hash of await Promise.all(jobs)) root.update(hash);
      progress(Math.min(offset + 4 * block, file.size));
      if (cancelled) throw new Error('Cancelled.');
    }
    return Array.from(root.digest(), b => b.toString(16).padStart(2, '0')).join('');
  }
  async function sendFile(file, card) {
    try {
      const connection = ws;
      if (!connection || connection.readyState !== WebSocket.OPEN || peerCount < 2) {
        throw new Error('Connect another terminal session or browser tab with the same link before sending.');
      }
      if (!Number.isSafeInteger(file.size) || file.size > MAX_FILE) throw new Error('Maximum file size is 1 PiB.');
      if (!file.name || file.name.length > 255) throw new Error('Filename must contain 1 to 255 characters.');
      if (!cryptoKey && !rawKey) throw new Error('Encryption key not loaded.');
      cancelled = false;
      const previous = pending?.sent || pending?.quick ? null : pending;
      if (previous && (previous.multiple || peerCount !== 2)) throw new Error('Resume unavailable with multiple receivers.');
      if (previous && Date.now() - previous.updated > RESUME_MS) throw new Error('Resume window expired.');
      if (previous && (file.name !== previous.fileName || file.size !== previous.fileSize)) throw new Error('Different file. Select the same file to resume.');
      activeUpload = true;
      const quick = !previous && document.getElementById('quickSend').checked;
      let source;
      let checkSeconds = 0;
      if (quick) {
        session.remove('upload');
        source = genId() + genId();
      } else {
        card.setStatus('Checking file so it can resume after an interruption…');
        await control({ type: 'file_preparing', fileName: file.name });
        const checking = performance.now();
        source = await fingerprint(file, bytes => card.setStatus(`Checked ${formatBytes(bytes)} of ${formatBytes(file.size)}`));
        checkSeconds = (performance.now() - checking) / 1000;
      }
      if (previous && previous.source !== source) throw new Error('Different file. Select the same file to resume.');
      const transferId = previous?.transferId ?? genId();
      pending = { quick, multiple: peerCount > 2, offered: previous?.offered ?? 0, transferId, source, fileName: file.name, fileSize: file.size, updated: Date.now() };
      if (!pending.quick) session.put('upload', pending);
      activeUpload = true;
      showPending('Sending ' + file.name);
      hideError();
      let startOffset = 0;
      if (previous) {
        const response = new Promise(resolve => {
          const timeout = setTimeout(() => resolve(-1), 4000);
          offsetReply = value => { clearTimeout(timeout); resolve(value); };
        });
        await control({ type: 'resume_upload', transferId, source });
        startOffset = await response;
        offsetReply = null;
        if (startOffset === 'complete') { card.setStatus('Already saved by receiver.', 'done'); return; }
        if (cancelled) throw new Error('Cancelled.');
        if (!Number.isSafeInteger(startOffset) || startOffset < 0 || startOffset > file.size ||
            (startOffset > previous.offered || (startOffset !== file.size && startOffset % CHUNK_SIZE))) throw new Error('Receiver checkpoint unavailable or expired.');
        const status = `Resuming from ${formatBytes(startOffset)} of ${formatBytes(file.size)}`;
        showPending(status);
        log(status);
      }
      const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
      const timing = { id: transferId, bytes: file.size - startOffset, started: performance.now(), check: checkSeconds, prepare: 0, drain: 0 };
      uploadTiming = timing;
      log(`Sending ${file.name}`);
      const send = async (encrypted) => {
        const waiting = performance.now();
        const deadline = Date.now() + 30000;
        while (connection.uploadPaused || connection.bufferedAmount > 1024 * 1024) {
          if (connection.readyState !== WebSocket.OPEN || Date.now() > deadline) throw new Error('Connection stalled');
          await new Promise(resolve => setTimeout(resolve, 4));
        }
        timing.drain += performance.now() - waiting;
        if (ws !== connection || connection.readyState !== WebSocket.OPEN || peerCount < 2) throw new Error('Peer disconnected');
        connection.send(encrypted);
      };
      const sendControl = async msg => send(await encryptLocal(new Uint8Array([0, ...new TextEncoder().encode(JSON.stringify(msg))])));
      if (!previous) await sendControl({ type: 'file_offer', transferId, source, fileName: file.name, fileSize: file.size, totalChunks });
      const idBytes = new TextEncoder().encode(transferId);
      let lastPaint = 0;
      const prepare = async start => {
        const bytes = new Uint8Array(await file.slice(start, start + BATCH_SIZE).arrayBuffer());
        if (cancelled || left) throw new Error('Cancelled.');
        const packets = [];
        for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
          const raw = bytes.subarray(offset, offset + CHUNK_SIZE);
          const makePacket = () => {
            const packet = new Uint8Array(21 + raw.length);
            packet[0] = 1;
            packet.set(idBytes, 1);
            new DataView(packet.buffer).setUint32(17, (start + offset) / CHUNK_SIZE);
            packet.set(raw, 21);
            return packet;
          };
          const packet = makePacket();
          if (!cryptoKey && workersEnabled) {
            packets.push(workerCipher(packet.buffer, 'encrypt', () => encryptLocal(makePacket()), [packet.buffer]));
          } else packets.push(encryptLocal(packet));
        }
        return Promise.all(packets);
      };
      // Two batches at most: one drains in order while the next is prepared.
      let next = startOffset < file.size ? prepare(startOffset) : null;
      for (let start = startOffset; start < file.size; start += BATCH_SIZE) {
        const end = Math.min(start + BATCH_SIZE, file.size);
        const current = next;
        next = end < file.size ? prepare(end) : null;
        next?.catch(() => {}); // The current send can fail before the next await.
        const waiting = performance.now();
        const ready = await current;
        timing.prepare += performance.now() - waiting;
        if (pending) {
          pending.offered = Math.max(pending.offered, end);
          pending.updated = Date.now();
          if (!pending.quick) session.put('upload', pending);
        }
        for (const encrypted of ready) {
          if (cancelled) throw new Error('Cancelled.');
          await send(encrypted);
        }
        const now = performance.now();
        if (now - lastPaint >= 100) {
          lastPaint = now;
          const seconds = (now - timing.started) / 1000;
          const rate = seconds >= 1 ? ` · ${((end - startOffset) / 1024 ** 2 / seconds).toFixed(1)} MiB/s` : '';
          card.setProgress(end / file.size * 100);
          card.setStatus(`${formatBytes(end)} of ${formatBytes(file.size)} sent${rate}`);
        }
      }
      await sendControl({ type: 'file_done', transferId });
      if (pending) { pending.sent = true; actions.textContent = 'Waiting for the other device'; }
      card.setProgress(100);
      card.setStatus('✓ Sent to relay', 'done');
      log(`${file.name} sent to relay`);
    } catch (err) {
      card.setStatus(err.message, 'error');
      log(`Could not send ${file.name}: ${err.message}`);
      showError(err.message);
      if (pending?.quick) {
        cancelUpload();
        actions.textContent = 'Quick send interrupted. Select the file again to restart.';
      } else if (pending) showPending(/expired|unavailable/.test(err.message) ? err.message : 'Select the same file to resume.');
    } finally { activeUpload = false; }
  }
  let sendQueue = Promise.resolve();
  function queueFile(file) {
    const card = createTransferCard('upload', file.name, file.size);
    card.setStatus('Queued to send');
    log(`Selected ${file.name} (${formatBytes(file.size)})`);
    sendQueue = sendQueue.then(() => sendFile(file, card));
  }
  setInterval(() => {
    void sweepStages().catch(() => {});
    if (!activeUpload && pending && Date.now() - pending.updated > RESUME_MS) showPending('Resume window expired.');
    for (const state of incomingFiles.values()) {
      if (Date.now() - state.updatedAt > 60000) {
        failDownload(state, 'Resume window expired.');
      }
    }
  }, 10000);

  /* ══════════════════════════════════════════════════════════════════════════
   *  DRAG & DROP / FILE INPUT
   * ══════════════════════════════════════════════════════════════════════════ */

  $dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    $dropzone.classList.add('drag-over');
  });
  $dropzone.addEventListener('dragleave', () => {
    $dropzone.classList.remove('drag-over');
  });
  $dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    $dropzone.classList.remove('drag-over');
    const files = e.dataTransfer?.files;
    if (files) {
      for (const f of files) queueFile(f);
    }
  });

  $fileInput.addEventListener('change', () => {
    const files = $fileInput.files;
    if (files) {
      for (const f of files) queueFile(f);
    }
    $fileInput.value = ''; // reset so same file can be re-selected
  });

  /* ══════════════════════════════════════════════════════════════════════════
   *  BOOT
   * ══════════════════════════════════════════════════════════════════════════ */

  async function boot() {
    try {
      await importKeyFromFragment();
    } catch (err) {
      showError(err.message);
      return; // error already shown in UI
    }
    void sweepStages().catch(() => {});
    connectWS();
  }

  window.addEventListener('hashchange', () => {
    if (window.location.hash.startsWith('#key=')) window.location.reload();
  });
  boot();
})();
