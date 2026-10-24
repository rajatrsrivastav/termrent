## Native terminal transfers

On desktops and laptops, `termrent` automatically starts an interactive Node.js
raw-mode interface when stdin and stdout are TTYs and TERM is not `dumb`.
No browser is needed. Start a room with `termrent`, then on another computer run:

```sh
termrent --join 'http://HOST:PORT/r/ROOM#key=SHARED_KEY'
```

Use the exact shared link, including its encryption key, and quote it in your
shell. The welcome screen offers **Send files**, **Receive files**, **Connect a
phone**, **Nearby devices**, and **Settings**. Use **Up/Down** and **Enter**, or
press the option's number. **Esc** goes back, **?** opens help, and **q** quits.
**Ctrl+C** or **Ctrl+D** quits from any screen. Terminal state is restored on exit.

**Send files** guides you through browsing or entering a path, reviewing the
filename and size, choosing a room, and confirming the transfer. Nothing is sent
until the final confirmation. Transfers go to **all other connected sessions in
the room**; individual device targeting is not part of the existing protocol.
If no other session is connected, choose a phone QR, a nearby room, or a shared
link, then return to review your file. Progress shows bytes and average speed
when available. “Sent to relay” means the file was uploaded; check the receiving
device to confirm it saved.

**Receive files** and **Settings** let you use the current receive folder, browse
folders, or enter an existing writable folder path. Folder changes apply to this
session, remain in effect when joining another room, and wait for active incoming
files to finish. Keep termrent open; complete incoming files save automatically.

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
when a filename already exists. Files are limited to 64 MiB each, with up to four
incoming transfers. Join only rooms whose participants you trust: received files
are saved automatically, but never executed. “Sent to relay” is not a delivery
acknowledgment. Interrupted transfers must be resent; disconnected native clients
can restart or rejoin using the same link.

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
`--join` requires an interactive terminal. Existing browser links remain supported
for backward compatibility. Existing flags are unchanged.

# ⚡ termrent

> **Bidirectional, cross-device, zero-config encrypted file exchange CLI.**

Launch a local relay server from your terminal, scan the generated QR code, and seamlessly exchange files end-to-end encrypted right in your browser. Perfect for transferring files between desktop and mobile devices on the same local network.

---

## ✨ Features

- **Zero-config**: Launch instantly from the terminal. No accounts or setup required.
- **E2E Encrypted**: AES-256-GCM end-to-end encryption. WebCrypto is used on secure origins; LAN HTTP mode uses the bundled audited crypto implementation (`@noble/ciphers`) with no CDN dependency. The server *never* sees your keys or plaintext data.
- **Cross-device**: Send files effortlessly between mobile, desktop, and tablet browsers.
- **Auto-discovery**: Connect instantly by scanning the terminal QR code or using mDNS local network discovery.
- **Lightweight**: No databases, CDNs, or external internet connections needed at runtime.

## 🚀 Quick Start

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

> **Note**: Files are assembled in memory and limited to **64 MiB each**. Transfers do not resume; resend after interruptions. "Sent to relay" means the sender queued the encrypted data, not that every receiver saved it.

## 🛠 Options

```text
termrent [options]

Options:
  -r, --room <id>     Room ID (3–32 chars); random by default
  -p, --port <num>    Port to listen on (0 chooses available port)
  -h, --host <addr>   Bind address (defaults to 0.0.0.0)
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
- **No Key Persistence**: Keys reside strictly in browser memory and are never written to `localStorage`, cookies, or IndexedDB. Reloading the page requires reopening the original URL.

### Threat Model

Serving executable JavaScript over unauthenticated HTTP carries distinct architectural implications. Termrent explicitly distinguishes between two operating environments:

- **Trusted LAN Mode (Default HTTP)**:
  - **Guarantees**: Protects file contents from the relay server itself and from passive network observation (eavesdropping) on the local network. The relay forwards only opaque binary ciphertext frames and never possesses the decryption key.
  - **Active Attacker Caveat**: Unauthenticated plain HTTP cannot defend against an **active network attacker (MITM)**. An attacker capable of intercepting and modifying LAN network traffic could alter the served JavaScript code in flight before execution and extract the fragment key. This is an inherent property of delivering executable code over unauthenticated HTTP, not a weakness in AES-GCM.
- **Untrusted Network Mode (Trusted HTTPS)**:
  - When transferring files across untrusted, public, or hostile networks, deploy termrent behind a trusted HTTPS reverse proxy (such as Caddy, Nginx, or Cloudflare Tunnel) with a valid TLS certificate and WebSocket upgrade (`wss://`) support. HTTPS provides transport-layer integrity for the client code, neutralizing active in-flight tampering and enabling native WebCrypto.

### Operational Limits

- **Room Authorization**: Room IDs function as routing identifiers, not secrets or authorization tokens. Anyone with the full link (including fragment key) can decrypt and send files within that room.
- **Capacity & Expiry**: By default, the relay allows up to 100 concurrent rooms, 10 peers per room, a 4 MiB WebSocket frame ceiling, and a 30-minute room inactivity timeout. Individual file transfers are buffered in memory up to 64 MiB per file.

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

## 📄 License

MIT
