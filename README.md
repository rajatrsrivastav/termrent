# termrent

[![npm downloads](https://img.shields.io/npm/dm/termrent)](https://www.npmjs.com/package/termrent)

Send encrypted files between terminals and browsers on the same network. Start a room on your computer, then join from another terminal or scan its QR code with a phone. The relay runs locally and forwards encrypted chunks.

## Quick start

Requires **Node.js 20.19 or newer**.

### Using `npx` (No installation needed)

Run directly from npm:
```sh
npx termrent
```

### Local Installation

Clone the repository and install dependencies:
```sh
git clone https://github.com/rajatrsrivastav/termrent.git
cd termrent
npm install
npm start
```

### Usage

```sh
# Start with default options (random room, random port)
npm start

# Or if installed globally / via npx
termrent --room myfiles --port 8080
```

1. Start `termrent` on one computer. Use its terminal controls or open its printed link in a browser.
2. On another computer, use `termrent --join '<shared-link>'` or open the link in a browser. On a phone, scan the QR code.
3. Keep the chosen terminal sessions or browser tabs open. Send with **s** in the terminal, or select/drop files in the browser. Every other connected session with the same key receives the file.

### Send one file from a script or SSH session

Open the room on the receiving device first, then run this command from the sending computer.

```sh
termrent --join 'http://HOST:PORT/r/ROOM#key=SHARED_KEY' --send ./archive.tar
```

The command sends to every other connected session, skips incoming files, and exits after uploading. It returns a nonzero status if no other session is present or the upload fails. Check the receiving device for confirmation that it saved the file.

### Large transfers

The file format supports up to **1 PiB per file** (2³² chunks of 256 KiB). For large archives and disk images, choose a terminal receiver with enough free space in its output folder. It checks capacity before accepting an offer and writes authenticated chunks to a private temporary file. The final filename appears after the complete file arrives. The output filesystem must support hard links. An abrupt process kill or power loss can leave a hidden `.termrent-*.part` file behind.

Browsers can send and receive files above 64 MiB. Large incoming files use browser-managed Blob storage in batches. If site storage is unavailable, the browser shares a 256 MiB memory budget across incoming files and retained downloads. Available storage, browser quotas, and device resources determine the practical maximum. Upgrade the relay and both endpoints together.

### Quick send from a phone

Select **Quick send** above the file picker to start sending immediately. The default resumable mode reads the whole file first to calculate its SHA-256 fingerprint. Quick send skips that pass and still encrypts and authenticates every chunk. If interrupted, select the file again to start over. The Activity panel shows receiver confirmation and the time spent checking the file, preparing encrypted data, and waiting for the connection.

### Reloading a phone during a transfer

Keep the interactive terminal running. Reloading the same phone tab automatically rejoins the room. The reconnect window is **60 seconds since the last transfer activity**.

- **Phone receiving from the terminal** — authenticated packets are checkpointed in encrypted batches in browser storage. On rejoin, the phone verifies the saved batches and requests the remaining bytes. The sender checks the original file identity, size, modification time, transfer ID, and requested offset. Keep the file in place until the phone finishes.
- **Phone sending to the terminal** — the browser file picker loses its selection on reload. At **Select the same file to resume**, choose the original file. The phone checks the name, size, and a SHA-256 fingerprint covering the entire file, then continues from the terminal’s confirmed write offset. The terminal verifies the fingerprint again before publishing the file.
- **Cancel** discards the active partial transfer. **Leave room** also clears the room key and reload information for that tab. Expired terminal partials are deleted while the terminal is running. Browser ciphertext is swept while a room page is open and on the next room visit if the tab was closed.
- Automatic continuation requires an interactive terminal peer and available tab storage. Receiving on the phone also needs IndexedDB. Restart if storage was cleared, the source changed, or the window expired. On a phone upload, Restart opens the picker for a fresh send. On a phone download, Restart asks the sender to choose the file again. Browser-to-browser, one-shot sends after the process exits, and phone uploads to multiple receivers require a fresh send after interruption.

### Measured transfer speed

On one Mac, headless Chromium and the terminal exchanged the same 64 MiB file over IPv4 loopback. Timing starts at file selection or terminal send and ends when the receiver has saved the file or finished its browser download. The HTTP-fallback runs disabled WebCrypto to exercise the JavaScript AES-GCM path. These are single-run desktop measurements. Physical phone throughput and Wi-Fi conditions remain unverified.

| Direction | Encryption path | Before | After |
| --- | --- | --- | --- |
| Browser → terminal | LAN HTTP fallback | 33.4 MiB/s in 1.915 s | 51.9 MiB/s in 1.233 s |
| Terminal → browser | LAN HTTP fallback | 43.6 MiB/s in 1.469 s | 66.3 MiB/s in 0.965 s |
| Browser → terminal | WebCrypto | 144.9 MiB/s in 0.442 s | 134.1 MiB/s in 0.477 s |
| Terminal → browser | WebCrypto | 104.1 MiB/s in 0.615 s | 93.9 MiB/s in 0.681 s |

The JavaScript fallback uses up to four local workers for independent authenticated chunks. File reads and encryption are batched, the relay still applies receiver backpressure, and progress updates are throttled. The WebCrypto runs include the added cost of full-source verification on upload and encrypted checkpoints on download.

A later upload-only comparison used three 64 MiB loopback runs per version. Overlapping preparation and sending, and transferring packet buffers directly to the JavaScript workers, raised median HTTP-fallback upload speed from 66.0 to 77.6 MiB/s (0.969 to 0.825 s). Median WebCrypto upload speed was 145.5 before and 141.3 MiB/s after. The sender prepares at most two 2 MiB batches and still waits for the socket and relay to drain.

On the phone, Activity shows the receiver-confirmed upload rate, file-check time, time waiting for file reads/encryption, and time waiting for the socket or relay. The confirmed rate covers the bytes sent in the current attempt and excludes the initial file check.

With the development dependencies and Playwright Chromium installed, run `node scripts/measure-transfer.js`. Add `--profile` to collect browser read times, native AES operations or worker turnaround, terminal write times, receive queue size, relay pauses, and progress updates. Concurrent operations overlap, so cumulative timings can exceed elapsed time.

## Native terminal transfers

On desktops and laptops, `termrent` automatically starts an interactive Node.js
raw-mode interface when stdin and stdout are TTYs and TERM is not `dumb`.
No browser is needed. Start a room with `termrent`, then on another computer run:

```sh
termrent --join 'http://HOST:PORT/r/ROOM#key=SHARED_KEY'
```

Use the exact shared link, including its encryption key, and quote it in your
shell. The welcome screen offers **Send a file**, **Receive files**, **Connect a
phone**, **Nearby devices**, and **Settings**. Use **Up/Down** and **Enter**, or
press the option's number. **Esc** goes back, **?** opens help, and **q** quits.
**Ctrl+C** or **Ctrl+D** quits from any screen. Terminal state is restored on exit.

Choose **Send a file**, then **Browse files**, **Downloads**, **Desktop**, or **Home**. Use the arrow keys and Enter to open folders and choose the file. Review its name and size, select the destination room, and confirm who will receive it. Nothing is sent
until the final confirmation. Transfers go to **all other connected sessions in
the room**; individual device targeting is not part of the existing protocol.
If no other session is connected, choose a phone QR, a nearby room, or a shared
link, then return to review your file. Progress shows bytes and average speed
when available. “Sent to relay” means the file was uploaded; check the receiving
device to confirm it saved.

Choose **Receive files** to see the current save location. Press **Enter** to accept it, or choose **Downloads**, **Desktop**, or **Home** where available. In **Browse folders**, use **Up/Down** and **Enter** to open a folder or its parent, **Esc** to go back, and **Save files here** to select the displayed location. Manual path entry is under **Advanced**.

From **Ready to receive**, press **Enter** to connect a phone, scan the QR, and choose a file on the phone. The terminal shows receive progress and the save location. Completed files save automatically. Existing files keep their names, and new copies get a numbered suffix.

**Connect a phone** displays the current room's QR code and connection status.
Connect both devices to the same Wi-Fi, scan with your camera, and open the link.
Keep that page open to send or receive. If the complete QR does not fit, resize
the terminal to the dimensions shown or open the shared link. Press **v** to
switch between QR and shared-link views. `--no-qr` uses the
shared link only. Treat that link as private: it contains the encryption key.

**Nearby devices** finds shared rooms over mDNS. Select a room and paste the key
from its owner's shared link; keys are never advertised through discovery. Press
**r** to refresh or **j** to use a full shared link. Discovery works on networks
that allow multicast. Joining changes the terminal session's room; a locally
hosted relay remains running for its existing browser peers until you quit.

Existing shortcuts remain available from the welcome screen: **f** browses files,
**s** enters a file path, **d** finds nearby rooms, **j** joins a shared link,
**l** connects a phone, and **p** shows connection details. Text fields support
**Backspace** and **Ctrl+U**. The interface updates changed rows in place, uses
plain text when color is unavailable or `NO_COLOR` is set, and keeps a help/quit
footer visible. Non-interactive terminals, `TERM=dumb`, and `--web` retain the
web relay workflow.

Incoming files save automatically to the current directory; use
`--output-dir /path/to/downloads` to choose another location. Only complete,
authenticated files are saved, with private permissions and numbered suffixes
when a filename already exists. Each session can receive up to four files concurrently. Join only rooms whose participants you trust: received files
are saved automatically, but never executed. “Sent to relay” is not a delivery
acknowledgment. See the phone reload instructions above for supported resume paths.

The shared link works in browsers on desktops, laptops, tablets, and phones.
Users can choose the terminal UI, the web UI, or both. QR-code pairing remains
available for mobile devices.
Terminal and browser peers share the same AES-256-GCM encrypted WebSocket
protocol; the key never enters the relay URL or relay messages. Existing room
limits, expiry, and mobile pairing continue to work.

The count represents devices, including your device. The local terminal and
browser count as one device; both can send and receive files. Devices are grouped
by the network address observed by the relay, with local interfaces and loopback
grouped together. Devices sharing an address behind NAT or a proxy may also count
as one. The connection count remains in the protocol for older clients and
transfer readiness; same-device transfers are still allowed. Opening the link
locally is optional.

`--web` explicitly selects the legacy web relay workflow. Non-interactive sessions
(pipes, redirected output, or terminals without raw mode) also keep that workflow;
interactive room browsing with `--join` requires a TTY. Use `--join` with `--send` for a one-shot upload. Existing browser links remain supported
for backward compatibility. Existing flags are unchanged.

## 🛠 Options

```text
termrent [options]

Options:
  -r, --room <id>     Room ID (3–32 chars); random by default
  -p, --port <num>    Port to listen on (0 chooses available port)
  -h, --host <addr>   Bind address (defaults to 0.0.0.0)
  -j, --join <url>    Join an existing room using its full shared link
      --send <file>   Send one file with --join and exit
      --output-dir <path>  Directory for files received by the terminal
      --web           Run a web-only relay
      --no-qr         Suppress QR code output
      --help          Show help
```

*Note: For wildcard binds, the CLI chooses the first external IPv4 interface. Firewall rules and Wi-Fi client isolation must allow the chosen TCP port. mDNS advertising is best effort.*

## 🔒 Security & Threat Model

### Encrypted file transfer

```mermaid
flowchart TD
    plain["Plaintext<br/>Original file bytes"] --> encrypt["AES-256-GCM Encryption<br/>256-bit secret key + 96-bit IV"]
    subgraph packet["Encrypted packet"]
        direction LR
        iv["IV<br/>12 bytes"] ~~~ ciphertext["Ciphertext<br/>Encrypted data"] ~~~ tag["Auth tag<br/>16 bytes"]
    end
    encrypt --> packet
    packet --> relay["WebSocket relay<br/>Forwards the encrypted packet"]
    relay --> decrypt["AES-256-GCM Decryption<br/>Using the same secret key"]
    decrypt --> output["Original file bytes"]

    classDef ivField fill:#191a1c,stroke:#505156,color:#fff
    classDef ciphertextField fill:#151d2d,stroke:#475778,color:#fff
    classDef tagField fill:#291c10,stroke:#755638,color:#fff
    class iv ivField
    class ciphertext ciphertextField
    class tag tagField
```

### Cryptography & Execution Contexts

- **Client-Side Encryption**: The CLI generates a random 256-bit AES-GCM key encoded into the URL fragment (`#key=...`). URL fragments are never transmitted to the HTTP server by browsers (RFC 3986 §3.5), and the client script strips the fragment from the URL bar immediately upon loading.
- **Dual-Engine AES-256-GCM**:
  - **Secure Origins (HTTPS / `localhost`)**: Uses native browser WebCrypto (`crypto.subtle`) with non-extractable keys.
  - **LAN HTTP Mode (`http://<ip>:<port>`)**: Modern browsers restrict `crypto.subtle` to secure contexts. When accessed over a typical LAN HTTP address (e.g., `http://192.168.1.42:8080`), termrent detects the absence of `crypto.subtle` and falls back to a locally served, audited pure JavaScript AES-GCM implementation ([`@noble/ciphers`](https://github.com/paulmillr/noble-ciphers)) with zero CDN or external internet dependencies.
- **Tab-scoped room key** — after removing the fragment, the browser keeps the key in room-specific `sessionStorage` for same-tab reloads. It lasts for the browser’s page session. Browsers can restore page sessions after a crash or tab restore. Use **Leave room** to explicitly erase it. HTTP requests, WebSocket URLs, relay storage, logs, cookies, IndexedDB, and `localStorage` do not carry the key. If tab storage is disabled, reopen the original shared link.

### Threat Model

Serving executable JavaScript over unauthenticated HTTP carries distinct architectural implications. Termrent explicitly distinguishes between two operating environments:

- **Trusted LAN Mode (Default HTTP)**:
  - **Guarantees**: Protects file contents from the relay server itself and from passive network observation (eavesdropping) on the local network. The relay forwards only opaque binary ciphertext frames and never possesses the decryption key.
  - **Active Attacker Caveat**: Unauthenticated plain HTTP cannot defend against an **active network attacker (MITM)**. An attacker capable of intercepting and modifying LAN network traffic could alter the served JavaScript code in flight before execution and extract the fragment key. This is an inherent property of delivering executable code over unauthenticated HTTP, not a weakness in AES-GCM.
- **Untrusted Network Mode (Trusted HTTPS)**:
  - When transferring files across untrusted, public, or hostile networks, deploy termrent behind a trusted HTTPS reverse proxy (such as Caddy, Nginx, or Cloudflare Tunnel) with a valid TLS certificate and WebSocket upgrade (`wss://`) support. HTTPS provides transport-layer integrity for the client code, neutralizing active in-flight tampering and enabling native WebCrypto.

### Operational Limits

- **Room Authorization**: Room IDs function as routing identifiers, not secrets or authorization tokens. Anyone with the full link (including fragment key) can decrypt and send files within that room.
- **Capacity & Expiry**: By default, the relay allows up to 100 concurrent rooms, 10 peers per room, a 4 MiB WebSocket frame ceiling, and a 30-minute room inactivity timeout. The relay limits the queued data for each receiver to 8 MiB and slows senders when receivers fall behind.

## 🏗 Architecture & Workflow

There is no database, persistence layer, or transpilation step.

- `bin/termrent.js`: CLI validation, room/key generation, QR output, and mDNS.
- `lib/server.js`: HTTP asset server and binary WebSocket relay; in-memory room management.
- `lib/crypto-utils.js`: Interoperable Node AES helpers.
- `public/`: Browser UI (`index.html`) and transfer protocol logic (`app.js`).
- `test/`: Core cryptography, network, and CLI regression tests, alongside Playwright end-to-end tests.

### Development Workflow

1. Install dependencies and browser binaries for testing:
   ```sh
   npm ci
   npx playwright install chromium firefox webkit
   ```
2. Start the dev server:
   ```sh
   npm run dev
   ```
3. Run checks and tests:
   ```sh
   npm run check
   ```

`npm run check` runs ESLint, verifies syntax and offline assets without compiling, executes Node.js unit tests, and runs Playwright end-to-end tests across Chromium, Firefox, and WebKit.

## npm releases

After checks pass on `main`, GitHub Actions publishes the current package and README to npm under the `latest` tag. A higher version in `package.json` starts a new release line. Otherwise the job increments the published patch version in the runner. Use `npx termrent@latest` to run the latest published version.

For initial setup, a package maintainer must authorize GitHub Actions under the npm package’s **Settings → Trusted Publisher**. Enter owner `rajatrsrivastav`, repository `termrent`, and workflow filename `check.yml`. Leave the environment empty and allow direct `npm publish`. After setup, rerun the publish job or manually run **Repository checks** on `main`.

## Maintainer & Contributing

[Rajat Srivastav](https://github.com/rajatrsrivastav) (`@rajatrsrivastav`) is the primary maintainer of `termrent` and the sole npm maintainer of the [`termrent`](https://www.npmjs.com/package/termrent) package.

- Report bugs and feature requests in [GitHub Issues](https://github.com/rajatrsrivastav/termrent/issues).
- Open a [pull request](https://github.com/rajatrsrivastav/termrent/pulls) against `main` with a clear description of the change.
- Before opening a PR, install dependencies and run the repo checks:

```sh
npm ci
npx playwright install chromium firefox webkit
npm run check
```

`npm run check` runs ESLint, the offline build/syntax check, Node.js unit tests, and Playwright end-to-end tests.

## 📄 License

[MIT](./LICENSE) — Copyright (c) 2026 Rajat Srivastav
