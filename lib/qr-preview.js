import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function createQrPreview() {
  let directory;
  return {
    open(lines, onError) {
      directory ??= mkdtempSync(join(tmpdir(), 'termrent-qr-'));
      const file = join(directory, 'pair.html');
      const modules = [];
      for (const [row, line] of lines.entries()) {
        for (let column = 0; column < line.length; column++) {
          const cell = line[column];
          if (cell === ' ' || cell === '▄') modules.push(`M${column + 4} ${row * 2 + 4}h1v1h-1z`);
          if (cell === ' ' || cell === '▀') modules.push(`M${column + 4} ${row * 2 + 5}h1v1h-1z`);
        }
      }
      const width = Math.max(...lines.map(line => line.length)) + 8;
      const height = lines.length * 2 + 8;
      writeFileSync(file, `<!doctype html><meta charset="utf-8"><title>Connect a phone · termrent</title>
<style>body{font:1rem system-ui;text-align:center;margin:2rem}svg{width:min(450px,90vw);height:auto}</style>
<h1>Connect a phone</h1><p>Use the same Wi-Fi. Scan with your camera and keep the page open.</p>
<svg role="img" aria-label="Room QR code" viewBox="0 0 ${width} ${height}" shape-rendering="crispEdges">
<rect width="${width}" height="${height}" fill="white"/><path d="${modules.join('')}"/></svg>`, { mode: 0o600 });
      const command = { darwin: 'open', win32: 'explorer.exe' }[process.platform] || 'xdg-open';
      const child = spawn(command, [file], { stdio: 'ignore', windowsHide: true });
      child.once('error', onError);
      child.once('exit', code => {
        if (code && !(process.platform === 'win32' && code === 1)) onError();
      });
      child.unref();
    },
    dispose() {
      if (directory) rmSync(directory, { recursive: true, force: true });
    },
  };
}
