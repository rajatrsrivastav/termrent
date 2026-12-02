import { emitKeypressEvents } from 'node:readline';
import { readdir, stat, access } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_FILE } from '../public/transfer-limits.js';
import qrcode from 'qrcode-terminal';

export function supportsTerminal(input = process.stdin, output = process.stdout) {
  return Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === 'function' && process.env.TERM !== 'dumb');
}
// eslint-disable-next-line no-control-regex
const clean = value => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
const size = bytes => {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const unit = Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10));
  return `${(bytes / 1024 ** unit).toFixed(1)} ${units[unit]}`;
};
const resolvePath = (value, cwd) => path.resolve(cwd, value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);

export function startTerminalUI(client, { input = process.stdin, output = process.stdout, shutdown, discovery, join, shareUrl = '', noQr = false, qrPreview, cwd = process.cwd(), home = os.homedir() }) {
  const wasRaw = Boolean(input.isRaw);
  const wasPaused = input.isPaused();
  const color = output.isTTY && !('NO_COLOR' in process.env);
  const accent = value => color ? `\x1b[1;36m${value}\x1b[0m` : value;
  let text = '', mode = 'home', disposed = false, busy = false;
  let directory = cwd, entries = [], selected = 0, chosenRoom, chosenFile;
  let generation = 0, notice = '', connectionError = '', discoveryNotice = '', qrError = '';
  let qrUrl, qrLines = [], previewStatus = '', frame = [], frameWidth, frameHeight;
  let helpFrom = 'home', resumeSend = false, transferState = '', linkOnly = false;
  const history = [], transfers = new Map();
  const otherSessions = () => Math.max(0, (client.peers || 0) - 1);
  const connectionState = () => {
    if (connectionError || client.ws?.readyState === 3) return 'Disconnected - use Join link or restart to reconnect.';
    if (client.ws?.readyState === 0) return 'Connecting...';
    if (transferState === 'transferring') return 'Transferring - keep both devices connected.';
    if (transferState === 'failed') return 'Failed - see the message below and try again.';
    if (transferState === 'completed') return 'Completed - check the receiving device for sent files.';
    if (mode === 'nearby') return 'Discovering nearby rooms...';
    if (!otherSessions()) return 'Waiting - only this computer is connected. Connect another device.';
    if ((client.devices || 0) > 1) return `Connected - ${client.devices - 1} other device(s) in this room.`;
    return `Connected - ${otherSessions()} other session(s), possibly on this computer.`;
  };
  const navigate = next => {
    history.push({ mode, selected, directory });
    mode = next; selected = 0; text = ''; notice = ''; generation++; busy = false;
  };
  const back = () => {
    if (mode === 'help') { mode = helpFrom; render(); return; }
    const previous = history.pop();
    mode = previous?.mode || 'home'; selected = previous?.selected || 0;
    if (mode === 'home') { chosenFile = undefined; resumeSend = false; }
    if (previous) directory = previous.directory;
    text = ''; notice = ''; generation++; busy = false;
    if (mode === 'files' || mode === 'folders') void loadFiles(directory);
    render();
  };
  const phone = () => navigate('pairing');
  const nearby = () => { navigate('nearby'); discovery?.refresh(); };
  const folderPath = () => navigate('folder-path');
  const places = [['Downloads', path.join(home, 'Downloads')], ['Desktop', path.join(home, 'Desktop')], ['Home', home]]
    .filter(([, folder]) => existsSync(folder));
  const shortcuts = receive => places.map(([name, folder]) => [name, folder, () => {
    if (receive) void setFolder(folder);
    else { navigate('files'); void loadFiles(folder); }
  }]);
  const menuItems = () => {
    if (mode === 'home') return [
      ['Send a file', 'Choose a file, connect a device, then confirm.', () => navigate('send')],
      ['Receive files', 'Choose where incoming files are saved.', () => navigate('receive')],
      ['Connect a phone', 'Scan a QR code on your phone.', phone],
      ['Nearby devices', 'Find shared rooms on your network.', nearby],
      ['Settings', 'Change the receive folder for this session.', () => navigate('settings')],
    ];
    if (mode === 'send') return [
      ['Browse files', 'Choose a file with the arrow keys.', () => { navigate('files'); void loadFiles(directory); }],
      ['Advanced: enter a file path', 'Type or paste the path to one file.', () => navigate('path')],
      ...shortcuts(false),
    ];
    if (mode === 'receive' || mode === 'settings') return [
      ['Use this folder', 'Ready to receive; files save automatically.', () => void setFolder(client.directory)],
      ['Browse folders', 'Choose a folder on this computer.', () => { navigate('folders'); void loadFiles(client.directory); }],
      ['Advanced: enter a folder path', 'Choose an existing writable folder.', folderPath],
      ['Connect a phone', 'Open this room on your phone.', phone],
      ...shortcuts(true),
    ];
    if (mode === 'destination') return [
      ['Connected room', otherSessions() ? `Send to all ${otherSessions()} other connected session(s).` : 'Connect another device before sending.', () => { if (otherSessions()) navigate('confirm'); else { notice = 'No other session is connected. Choose a connection method below.'; render(); } }],
      ['Connect a phone', 'Use the same Wi-Fi and scan the QR.', phone],
      ['Nearby devices', 'Select a room, then enter its shared key.', nearby],
      ['Join using a shared link', 'Paste the link from the other device.', () => navigate('link')],
    ];
    return [];
  };
  const draw = (lines, width, height) => {
    if (disposed) return;
    if (width !== frameWidth || height !== frameHeight) {
      output.write('\x1b[H\x1b[2J'); frame = []; frameWidth = width; frameHeight = height;
    }
    let changes = '';
    for (let i = 0; i < Math.max(frame.length, lines.length); i++) {
      if (frame[i] !== lines[i]) changes += `\x1b[${i + 1};1H\x1b[2K${lines[i] || ''}`;
    }
    if (changes) output.write(changes);
    frame = lines;
  };
  const render = () => {
    if (disposed) return;
    const width = Math.max(1, (output.columns || 80) - 1);
    const height = Math.max(2, output.rows || 24);
    const shortPath = (value, label = 9) => value.length + label > width ? '…' + value.slice(-Math.max(1, width - label - 1)) : value;
    const plain = line => clean(line).slice(0, width);
    const footer = plain(`${mode === 'waiting' ? 'Enter: connect a phone  Esc: back' : mode === 'home' ? 'Enter: select' : busy && ['link', 'key'].includes(mode) ? 'Connecting...' : mode === 'pairing' && resumeSend ? 'Enter: review  Esc: back' : 'Esc: back'}${mode === 'pairing' && !noQr ? linkOnly ? '  v: QR' : '  v: link' : ''}  ?: help  ${['path', 'folder-path', 'link', 'key'].includes(mode) ? 'Ctrl+C' : 'q'}: quit`);
    const lines = height < 16 ? ['termrent', connectionState(), ''] : ['termrent', 'Send files securely between your devices.', '-'.repeat(Math.min(width, 56)), connectionState(), ''];
    if (mode === 'pairing') {
      if (shareUrl && !noQr && !linkOnly && qrUrl !== shareUrl) {
        qrUrl = shareUrl; qrLines = []; qrError = ''; previewStatus = '';
        try { qrcode.generate(shareUrl, { small: true }, qr => { qrLines = qr.trimEnd().split('\n'); }); }
        catch { qrError = 'QR unavailable. Open the shared link below instead.'; }
      }
      const instructions = ['Connect a phone', '1. Connect both devices to the same Wi-Fi.', '2. Scan with your camera and open the link.', connectionState(), notice || (resumeSend ? 'Then press Enter to review and send your file.' : 'Keep the page open to send or receive files.')];
      const instructionRows = height - qrLines.length - 1;
      const compactInstructions = ['Connect a phone on the same Wi-Fi.', 'Scan, open the link, and keep it open.'];
      const qrInstructions = instructions.length <= instructionRows
        ? instructions
        : compactInstructions.slice(0, Math.max(0, instructionRows));
      const qrWidth = Math.max(0, ...qrLines.map(line => line.length));
      // A complete symbol has priority over decoration; never clip a QR code.
      if (!noQr && !linkOnly && qrLines.length && qrWidth <= width && instructionRows >= 0) {
        const qr = qrLines.map(line => color ? `\x1b[97;40m${line}\x1b[0m` : line);
        const content = [...qrInstructions.map(plain), ...qr];
        const spare = height - 1 - content.length;
        const linkLines = clean(shareUrl).match(new RegExp(`.{1,${width}}`, 'g')) || [];
        if (spare >= linkLines.length + 1) content.push('Shared link (keep private):', ...linkLines);
        while (content.length < height - 1) content.push('');
        draw([...content, footer], width, height); return;
      }
      lines.splice(0, lines.length, ...compactInstructions, connectionState(), '');
      if (!shareUrl) lines.push('No shared link available. Restart termrent to create a room.');
      else {
        if (qrError && !linkOnly) lines.push(qrError);
        else if (noQr) lines.push('QR disabled (--no-qr). Open the link instead.');
        else if (!linkOnly && qrLines.length && qrPreview) {
          if (!previewStatus) {
            previewStatus = 'QR preview opens in your browser.';
            const previewFailed = () => {
              previewStatus = 'Browser unavailable. Open the shared link instead.';
              queueMicrotask(render);
            };
            try { qrPreview.open(qrLines, previewFailed); }
            catch { previewFailed(); }
          }
          lines.push(previewStatus);
        }
        lines.push('Shared link (keep private):', ...(clean(shareUrl).match(new RegExp(`.{1,${width}}`, 'g')) || []));
      }
    } else if (mode === 'files' || mode === 'folders' || mode === 'nearby') {
      lines.push(mode === 'nearby' ? 'Nearby rooms - choose one to connect' : mode === 'folders' ? 'Choose a receive folder' : 'Step 1 of 3 - Choose a file');
      if (mode !== 'nearby') lines.push(shortPath(directory, 0));
      else lines.push('Rooms require the key from their owner. r: refresh, j: join link');
      const list = mode === 'nearby' ? discovery?.list || [] : entries;
      selected = Math.max(0, Math.min(selected, list.length - 1));
      const visible = Math.max(1, height - lines.length - 5);
      const start = Math.max(0, selected - visible + 1);
      for (let i = start; i < Math.min(list.length, start + visible); i++) {
        const item = list[i];
        lines.push(`${i === selected ? '>' : ' '} ${mode === 'nearby' ? `${item.name} - room ${item.room}` : `${item.here ? '' : item.directory ? '[folder] ' : ''}${item.name}`}`);
      }
      if (!list.length) lines.push(busy ? 'Loading...' : mode === 'nearby' ? 'No rooms found. Connect a phone or use a shared link.' : 'No files found. Try another folder or enter a path.');
      if (mode === 'nearby' && discoveryNotice) lines.push(discoveryNotice);
      lines.push('Up/Down: choose  Enter: select');
    } else if (['path', 'folder-path', 'link', 'key'].includes(mode)) {
      lines.push(mode === 'key' ? `Pair with room ${chosenRoom.room}. Key from its shared link:` : mode === 'link' ? 'Paste the full shared room link:' : mode === 'folder-path' ? 'Receive folder - enter an existing folder path:' : 'Step 1 of 3 - Enter a file path:');
      lines.push(mode === 'key' ? '*'.repeat(text.length) : mode === 'link' ? (text ? '[link hidden]' : '> ') : `> ${text}`);
      lines.push('Enter: continue  Backspace: edit  Ctrl+U: clear');
    } else if (mode === 'review' || mode === 'destination' || mode === 'confirm') {
      lines.push(mode === 'confirm' ? 'Step 3 of 3 - Confirm transfer' : 'Step 2 of 3 - Review file and choose a destination');
      if (chosenFile) lines.push(`File: ${chosenFile.name}`, `Size: ${size(chosenFile.bytes)}`);
      if (mode === 'review') lines.push('', 'Enter: choose a destination  f: choose another file');
      if (mode === 'confirm') lines.push('', `Destination: this room (${otherSessions()} other session(s))`, 'All connected sessions in this room receive the file.', 'Enter: send file');
    } else if (mode === 'receiving') {
      lines.splice(0, lines.length, 'Receiving files', `Save to: ${shortPath(client.directory)}`);
    } else if (mode === 'waiting') {
      lines.push('Ready to receive', `Save to: ${shortPath(client.directory)}`, 'Incoming files save automatically when complete.', 'Existing files are kept; new copies get a numbered name.', 'l: connect a phone  j: join a shared link  c: change folder');
    } else if (mode === 'help') {
      const tips = {
        home: ['Welcome', 'Use Up/Down and Enter, or a number, to choose an action.'],
        send: ['Send files', 'Choose Browse files or Enter a file path.'],
        files: ['Browse files', 'Enter opens a folder or reviews the selected file.'],
        path: ['File path', 'Paste a path. Enter reviews it; nothing sends yet.'],
        review: ['Review file', 'Check the name and size; Enter chooses a destination.'],
        destination: ['Destination', 'Choose this room or connect to another one.'],
        confirm: ['Confirm transfer', 'Enter sends to every other session in this room.'],
        receive: ['Receive files', 'Choose a save folder, then connect the sender.'],
        settings: ['Settings', 'Receive folder changes apply only to this session.'],
        folders: ['Receive folder', 'Open a folder, then select [Save here].'],
        'folder-path': ['Folder path', 'Enter an existing writable folder; ~ expands to home.'],
        waiting: ['Receive files', 'Keep termrent open. Complete files save automatically.'],
        pairing: ['Connect a phone', 'Use the same Wi-Fi. Scan, open the link, and keep it open.'],
        nearby: ['Nearby devices', 'Select a room and enter the key from its owner.'],
        link: ['Join link', 'Paste the full shared link, including #key=... .'],
        key: ['Pairing key', 'Paste the private key from the room owner\'s link.'],
        transfers: ['Transfers', 'Keep both devices open until the file is saved.'],
        devices: ['Connections', 'Devices can have several terminal/browser sessions.'],
      };
      const [title, tip] = tips[helpFrom] || tips.home;
      lines.push(`Help - ${title}`, tip, 'Esc goes back. Ctrl+C or Ctrl+D quits at any time.', '', 'Shortcuts from the welcome screen:', 'f: browse files  s: enter a file path', 'd: nearby rooms  j: join a shared link', 'l: connect a phone  p: connection details', '', 'Files go to every connected session in the room.', 'A shared link contains a private encryption key.', 'Share it only with people you trust.');
    } else if (mode === 'devices') {
      lines.push('Connection details', `${client.devices || 0} device(s), including this computer`, `${client.peers || 0} connected terminal/browser session(s)`, 'Several sessions can belong to the same device.', 'Shared network addresses may group devices together.', 'l: connect a phone  j: join a shared link');
    } else if (mode === 'transfers') {
      lines.push(transferState === 'transferring' ? 'Sending your file' : transferState === 'failed' ? 'Transfer failed' : 'Transfer finished', 'l: connect a phone  Enter: return to welcome');
    }
    const menu = menuItems();
    if (menu.length) {
      lines.push(mode === 'home' ? 'What would you like to do?' : mode === 'send' ? 'Step 1 of 3 - Choose a file' : mode === 'receive' || mode === 'settings' ? `Receive folder: ${shortPath(client.directory, 16)}` : 'Choose a destination');
      const expanded = lines.length + menu.length * 2 + 2 <= height - 1;
      const visible = Math.max(1, height - lines.length - 3);
      const start = expanded ? 0 : Math.max(0, selected - visible + 1);
      for (let i = start; i < Math.min(menu.length, expanded ? menu.length : start + visible); i++) {
        lines.push(`${i === selected ? '>' : ' '} ${i + 1}. ${menu[i][0]}`);
        if (expanded) lines.push(`     ${menu[i][1]}`);
      }
      if (mode === 'receive' || mode === 'settings') lines.push('Folder changes apply to this session only.');
    }
    if (busy) lines.push(['link', 'key'].includes(mode) ? 'Connecting... Please wait.' : 'Please wait... Esc: cancel this step');
    for (const item of [...transfers.values()].slice(-2)) {
      const pct = item.total ? Math.min(100, Math.floor(item.bytes / item.total * 100)) : 100;
      if (mode === 'receiving' && item.direction !== 'receive') continue;
      const filled = Math.floor(pct / 10);
      const elapsed = (Date.now() - item.started) / 1000;
      const speed = elapsed >= 1 && item.bytes > 0 ? ` | ${size(item.bytes / elapsed)}/s` : '';
      lines.push(`${item.direction === 'send' ? 'Send' : 'Receive'}: ${item.name}`, `[${'#'.repeat(filled)}${'-'.repeat(10 - filled)}] ${pct}% ${size(item.bytes)} / ${size(item.total)}${speed}`);
    }
    if (notice) lines.push('', notice);
    const content = lines.map(plain);
    // Reserve the footer, and keep actionable feedback visible in short terminals.
    if (content.length > height - 1) {
      content.length = height - 1;
      if (notice && height > 3) content[height - 2] = plain(notice);
    }
    while (content.length < height - 1) content.push('');
    content[0] = accent(content[0]);
    draw([...content, footer], width, height);
  };
  const safeMessage = value => {
    let message = clean(value);
    if (shareUrl) message = message.split(shareUrl).join('[shared link hidden]');
    return message.replace(/#key=[^\s]+/g, '#key=[hidden]').replace(/[A-Za-z0-9_-]{43}/g, '[key hidden]');
  };
  const status = message => {
    if (disposed) return;
    const value = safeMessage(message);
    if (/^Connected$|^\d+ device\(s\)/.test(value)) connectionError = '';
    else if (/^Disconnected|^Connection error/.test(value)) {
      connectionError = value; notice = 'Connection lost. Join a shared link or restart to reconnect.';
      if (transferState === 'transferring') transferState = 'failed';
    } else if (/^Receive failed|^Transfer timed out/.test(value)) { transferState = 'failed'; notice = `${value}. Ask the sender to try again.`; }
    else if (/^Saved:/.test(value)) { transferState = 'completed'; notice = value; }
    else if (/^Sent to relay:/.test(value)) { transferState = 'completed'; notice = 'File sent to relay. Check the receiving device to confirm it saved.'; }
    else if (value.startsWith('Sender is checking ')) {
      if (mode === 'pairing' || mode === 'waiting') navigate('receiving');
      notice = value;
    } else if (/^Incoming:/.test(value)) notice = '';
    else notice = value;
    render();
  };
  const discoveryStatus = message => { discoveryNotice = safeMessage(message); render(); };
  // Room counts can change without a device-count status event (e.g. another
  // browser tab on this computer). Read the client state after its message queue.
  const presence = (_data, binary) => { if (!binary) void client.queue?.then(render, render); };
  let lastProgressPaint = 0;
  const progress = item => {
    if (disposed) return;
    if (item.direction === 'receive' && mode !== 'receiving' && (!transfers.has(item.id) || item.bytes === 0)) navigate('receiving');
    transfers.set(item.id, { ...item, started: transfers.get(item.id)?.started ?? Date.now() });
    if (transfers.size > 8) transfers.delete(transfers.keys().next().value);
    transferState = 'transferring';
    const now = Date.now();
    if (item.bytes === 0 || item.bytes === item.total || now - lastProgressPaint >= 100) {
      lastProgressPaint = now;
      render();
    }
  };
  const selectFile = async filename => {
    const request = ++generation; busy = true; notice = ''; render();
    try {
      const info = await stat(filename);
      if (disposed || request !== generation) return;
      if (!info.isFile() || info.size > MAX_FILE) throw new Error('Choose a regular file of at most 1 PiB.');
      chosenFile = { path: filename, name: path.basename(filename), bytes: info.size };
      resumeSend = true; navigate('review');
    } catch (err) { if (!disposed && request === generation) notice = `Cannot select file: ${safeMessage(err.message)}`; }
    finally { if (request === generation) busy = false; render(); }
  };
  const send = async () => {
    if (!chosenFile || !otherSessions()) { notice = 'Connect another session before sending.'; render(); return; }
    const filename = chosenFile.path;
    mode = 'transfers'; history.length = 0; busy = false; resumeSend = false; notice = ''; transferState = 'transferring'; render();
    try { await client.sendFile(filename); if (!disposed) { transferState = 'completed'; notice = 'File sent to relay. Check the receiving device to confirm it saved.'; } }
    catch (err) { if (!disposed) { transferState = 'failed'; notice = `Send failed: ${safeMessage(err.message)}. Reconnect or choose the file again.`; } }
    render();
  };
  const setFolder = async target => {
    const request = ++generation; busy = true; notice = ''; render();
    try {
      if (client.incoming?.size) throw new Error('Wait for incoming files to finish before changing the folder.');
      const info = await stat(target); await access(target, constants.W_OK | constants.X_OK);
      if (disposed || request !== generation) return;
      if (!info.isDirectory()) throw new Error('Choose an existing folder.');
      if (client.incoming?.size) throw new Error('Wait for incoming files to finish before changing the folder.');
      client.directory = target; navigate('waiting'); notice = 'Receive folder updated for this session.';
    } catch (err) { if (!disposed && request === generation) notice = `Cannot use folder: ${err.code === 'EACCES' ? 'You do not have permission to save here.' : err.code === 'ENOENT' ? 'This folder is unavailable.' : safeMessage(err.message)}`; }
    finally { if (request === generation) busy = false; render(); }
  };
  const loadFiles = async target => {
    const request = ++generation; busy = true; notice = ''; render();
    try {
      const items = await readdir(target, { withFileTypes: true });
      if (disposed || request !== generation || !['files', 'folders'].includes(mode)) return;
      directory = target;
      entries = [ ...(mode === 'folders' ? [{ name: 'Save files here', here: true, path: target }] : []), { name: '.. (Parent folder)', directory: true, path: path.dirname(target) }, ...items.filter(item => item.isDirectory() || mode === 'files' && item.isFile()).map(item => ({ name: item.name, directory: item.isDirectory(), path: path.join(target, item.name) })).sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)) ];
      selected = 0;
    } catch (err) { if (request === generation) { entries = []; notice = 'This folder cannot be opened. Press Esc to choose another folder.'; } }
    finally { if (request === generation) { busy = false; render(); } }
  };
  const connect = async url => {
    if (!join) { notice = 'Joining unavailable; restart with --join.'; render(); return; }
    busy = true; notice = 'Connecting to the shared room...'; render();
    // Joining replaces the live client. Keep navigation locked until it settles.
    try {
      const next = await join(url);
      if (disposed) { await next.close(); return; }
      client.removeListener('status', status); client.removeListener('progress', progress);
      client.ws?.removeListener('message', presence);
      client = next; shareUrl = url; transfers.clear(); transferState = ''; connectionError = '';
      client.on('status', status); client.on('progress', progress);
      client.ws?.on('message', presence);
      history.length = 0; mode = resumeSend ? 'destination' : 'home'; selected = 0;
      notice = 'Room joined. Keep the other device connected.';
    } catch (err) { notice = `Could not join: ${safeMessage(err.message)}. Check the link and network, then try again.`; }
    finally { busy = false; render(); }
  };
  const keypress = (character, key = {}) => {
    if ((key.ctrl && key.name === 'c') || (key.ctrl && key.name === 'd')) { shutdown(); return; }
    if (key.name === 'escape') { if (busy && ['link', 'key'].includes(mode)) return; back(); return; }
    if (busy) return;
    if (['path', 'folder-path', 'link', 'key'].includes(mode)) {
      if (key.name === 'return') {
        const value = text.trim().replace(/^(['"])(.*)\1$/, '$2');
        if (!value) { notice = 'Enter a value, or press Esc to go back.'; render(); return; }
        const previous = mode; text = '';
        if (previous === 'path') void selectFile(resolvePath(value, cwd));
        else if (previous === 'folder-path') void setFolder(resolvePath(value, cwd));
        else void connect(previous === 'key' ? `${chosenRoom.url}#key=${value}` : value);
      } else if (key.name === 'backspace') text = Array.from(text).slice(0, -1).join('');
      else if (key.ctrl && key.name === 'u') text = '';
      else if (character && !key.ctrl && !key.meta) text += clean(character);
    } else {
      if (key.name === 'q') { shutdown(); return; }
      if (character === '?') { helpFrom = mode; mode = 'help'; render(); return; }
      if (mode === 'help') { if (key.name === 'return') mode = helpFrom; render(); return; }
      const menu = menuItems();
      if (menu.length && key.name === 'up') selected = (selected + menu.length - 1) % menu.length;
      else if (menu.length && key.name === 'down') selected = (selected + 1) % menu.length;
      else if (menu.length && key.name === 'return') menu[selected][2]();
      else if (menu.length && /^[1-9]$/.test(character || '') && menu[Number(character) - 1]) menu[Number(character) - 1][2]();
      else if (mode === 'files' || mode === 'folders' || mode === 'nearby') {
        const list = mode === 'nearby' ? discovery?.list || [] : entries;
        if (key.name === 'up') selected = Math.max(0, selected - 1);
        else if (key.name === 'down') selected = Math.min(list.length - 1, selected + 1);
        else if (key.name === 'return' && list[selected]) {
          const item = list[selected];
          if (mode === 'nearby') { chosenRoom = item; navigate('key'); }
          else if (item.here) void setFolder(item.path);
          else if (item.directory) { history.push({ mode, selected, directory }); void loadFiles(item.path); }
          else void selectFile(item.path);
        } else if (key.name === 'r' && mode === 'nearby') discovery?.refresh();
        else if (key.name === 'j' && mode === 'nearby') navigate('link');
        else if (key.name === 'l' && mode === 'nearby') phone();
      } else if (mode === 'waiting' && key.name === 'return') phone();
      else if (mode === 'review' && key.name === 'return') navigate('destination');
      else if (mode === 'confirm' && key.name === 'return') void send();
      else if (mode === 'pairing' && key.name === 'v' && !noQr) linkOnly = !linkOnly;
      else if (mode === 'pairing' && key.name === 'return') {
        if (resumeSend && otherSessions()) { history.length = 0; mode = 'review'; selected = 0; }
        else { notice = otherSessions() ? 'Device connected. Press Esc to return to the menu.' : 'Waiting for your phone. Scan the code and keep the page open.'; }
      } else if (mode === 'transfers' && key.name === 'return') { mode = 'home'; selected = 0; }
      else if (['home', 'send', 'review', 'waiting', 'devices', 'transfers'].includes(mode)) {
        if (key.name === 's') navigate('path');
        else if (key.name === 'f') { navigate('files'); void loadFiles(directory); }
        else if (key.name === 'd') nearby();
        else if (key.name === 'j') navigate('link');
        else if (key.name === 'l') phone();
        else if (key.name === 'p') navigate('devices');
        else if (key.name === 'c' && mode === 'waiting') folderPath();
      }
    }
    render();
  };
  emitKeypressEvents(input);
  input.setRawMode(true); input.resume(); input.on('keypress', keypress);
  client.on('status', status); client.on('progress', progress);
  client.ws?.on('message', presence);
  discovery?.on('change', render); discovery?.on('status', discoveryStatus);
  output.on?.('resize', render);
  output.write('\x1b[?1049h\x1b[?25l'); render();
  return () => {
    if (disposed) return;
    disposed = true; generation++;
    input.removeListener('keypress', keypress);
    client.removeListener('status', status); client.removeListener('progress', progress);
    client.ws?.removeListener('message', presence);
    discovery?.removeListener('change', render); discovery?.removeListener('status', discoveryStatus);
    output.removeListener?.('resize', render);
    input.setRawMode(wasRaw); if (wasPaused) input.pause();
    output.write('\x1b[0m\x1b[?25h\x1b[?1049l');
  };
}
