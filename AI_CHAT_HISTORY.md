# AI-Assisted Development History — termrent

**Terminal Application course submission**

**Development period:** 2 September–10 October 2026 (IST, UTC+05:30)

**Final application revision:** `fb250cdf9ae40c345e61ad6ad181c73f024cdf07`

**Development ending timestamp:** `2026-10-10T06:14:13+05:30`

## Provenance and reading guide

This is a **reconstructed development conversation**, not a verbatim chat export. The developer requests and Codex approaches below are editorial reconstructions of the engineering work evidenced by Git, intended to make its planning, implementation, and review understandable. They do not establish that these exact prompts were sent, that Codex authored particular lines, or that a particular debugging session occurred. No original AI conversation transcript is tracked in the inspected repository.

The evidence is the ten existing project commits, their diffs and historical file contents, the README, all tracked source and test files, package metadata and lockfile, and CI configuration. Implementation statements describe recorded code; engineering rationale is reconstructed interpretation. Test additions establish coverage, not historical execution results. Fresh verification performed while preparing this document is reported separately at the end.

The ending date comes directly from `git show -s --format='%aI%n%cI' fb250cdf`: both author and committer timestamps are **10 October 2026, 06:14:13 +05:30**. The later documentation commit adding this record is outside the application-development timeline.

## Commit timeline

All timestamps below use the offset recorded by Git, UTC+05:30. Commit links identify the original project history.

| Date and time | Commit | Recorded milestone |
| --- | --- | --- |
| 2 Sep 2026, 09:11:31 | [f833ee0](https://github.com/rajatrsrivastav/termrent/commit/f833ee0e348ef3ee19960a43ea5b69d15f451dc7) | Initial README and proposed architecture |
| 2 Sep 2026, 19:18:42 | [faf82b3](https://github.com/rajatrsrivastav/termrent/commit/faf82b3881d2d66502c28b3919c43ba595f0d604) | Package setup and Node encryption primitives |
| 4 Sep 2026, 21:07:16 | [136aa83](https://github.com/rajatrsrivastav/termrent/commit/136aa832d9781bb26317b2b7ee543fe5e22a75e7) | CLI-launched encrypted browser exchange |
| 6 Sep 2026, 16:42:09 | [ba1300c](https://github.com/rajatrsrivastav/termrent/commit/ba1300c5df45abadb08b81abe550ab3f4e63ac33) | Lint, validation scripts, and regression tests |
| 9 Sep 2026, 20:26:35 | [fd0ae79](https://github.com/rajatrsrivastav/termrent/commit/fd0ae79b8eec6ed41123b953188c6fe9e932447e) | Continuous integration |
| 13 Sep 2026, 14:53:28 | [76de7a8](https://github.com/rajatrsrivastav/termrent/commit/76de7a8ef62da75ffeb90dd864bdd930e613933d) | Workflow and security-boundary documentation |
| 15 Sep 2026, 14:03:30 | [fe598bb](https://github.com/rajatrsrivastav/termrent/commit/fe598bbfd7f172695e83825d335eba7b145bc1aa) | README presentation and npx instructions |
| 15 Sep 2026, 15:20:44 | [4274acc](https://github.com/rajatrsrivastav/termrent/commit/4274acc11300395f37dd597f5a1af7d490860139) | Fallback-crypto explanation and threat model |
| 10 Oct 2026, 04:55:23 | [3d2e650](https://github.com/rajatrsrivastav/termrent/commit/3d2e65023379ca9030cb767bff96863efda81487) | Native terminal client, discovery, and initial TUI |
| 10 Oct 2026, 06:14:13 | [fb250cd](https://github.com/rajatrsrivastav/termrent/commit/fb250cdf9ae40c345e61ad6ad181c73f024cdf07) | Guided menus, confirmation, receive folders, and integrated QR pairing |

## 1. Establishing the product and trust boundaries

**2 September 2026, 09:11 — `f833ee0`**

**Changed file:** `README.md`

### Developer Request — reconstructed

Plan a terminal-launched tool for exchanging files between devices on a local network. Make pairing simple and keep file contents confidential as they pass through the local relay.

### AI Approach — reconstructed

Separate routing from encryption. A room identifier belongs in the URL path so the relay can route connections; the symmetric encryption key belongs in the shared URL fragment so it is not included in browser HTTP requests. Use a local Node service and browser clients to avoid requiring a custom mobile installation.

The initial README proposes an in-memory room manager, WebSocket forwarding, QR pairing, mDNS advertising, expiry, and backpressure. The useful architectural constraint is a small system with no database and no remote account service.

### Implementation

This commit contains only a README. Its directory tree and workflow describe intended software, not an already implemented terminal transfer client. In particular, the browser-to-browser diagram is stronger evidence of the initial interaction model than the phrase “entirely from the terminal.”

The proposed encrypted packet is a 12-byte IV followed by ciphertext and a 16-byte authentication tag. The document distinguishes encrypted file metadata from the visible room routing identifier.

### Verification

`git show --stat f833ee0` records one file and no executable implementation or tests. Its Node.js 18 requirement is an early documentation statement; subsequent package metadata requires Node.js 20.19.0 or newer.

### Outcome

The first milestone defines the product and protocol direction. It does not prove working transfers, npm publication, or native terminal file selection.

## 2. Implementing the encryption foundation

**2 September 2026, 19:18 — `faf82b3`**

**Changed files:** `.gitignore`, `package.json`, `package-lock.json`, `lib/crypto-utils.js`

### Developer Request — reconstructed

Turn the design into a reproducible Node.js package and implement encryption helpers that future browser and terminal clients can share at the protocol level.

### AI Approach — reconstructed

Keep cryptography separate from networking and presentation. Use Node's cryptographic primitives, validate external key encodings, and define an explicit packet layout so another implementation can interoperate without sharing Node-specific APIs.

### Implementation

`generateKey()` returns 32 random bytes. `keyToBase64Url()` encodes the key for a URL fragment; `base64UrlToKey()` requires a canonical 43-character base64url representation and checks that decoding and re-encoding agree. `generateRoomId()` validates lengths from 3 to 32 and chooses characters with `crypto.randomInt()`.

`encryptChunk()` uses AES-256-GCM with a fresh 12-byte random IV and appends the 16-byte tag. `decryptChunk()` validates key and packet lengths, sets the authentication tag, and reports authentication failure rather than returning unauthenticated plaintext.

The package uses ES modules and declares `ws`, `bonjour-service`, `qrcode-terminal`, and `@noble/ciphers`. The lockfile is introduced here. `.gitignore` excludes dependencies, package archives, environment files, coverage, and test results.

### Verification

The helper functions and dependency declarations are present in this commit. Automated interoperability tests arrive in `ba1300c`; there is no basis for claiming that those tests ran at this earlier milestone.

### Outcome

A reusable encryption layer exists before the relay and UI. The presence of Node helpers alone does not mean CLI-to-CLI file transfer exists yet.

## 3. Delivering the first working application architecture

**4 September 2026, 21:07 — `136aa83`**

**Changed files:** `bin/termrent.js`, `lib/server.js`, `public/app.js`, `public/index.html`, `package.json`, `package-lock.json`

### Developer Request — reconstructed

Implement the local relay and browser transfer workflow. Starting one command should produce a room link and QR code that another device can use.

### AI Approach — reconstructed

Keep the CLI responsible for configuration and lifecycle, the relay responsible for transport, and clients responsible for encryption and transfer validation. Bound memory at multiple layers rather than relying only on a maximum file size. Treat completion as a protocol event that must be validated, not as an assumption made when a socket remains open.

### Implementation

`bin/termrent.js` uses strict `node:util` argument parsing, validates room IDs and ports, generates the room and key, and starts `createServer()`. Port `0` requests an available port. A wildcard bind advertises the first external IPv4 address; a specific bind address is used in the link. The CLI prints the link, optionally renders a QR code, and advertises the room through mDNS without advertising the key. Shutdown closes networking resources.

`lib/server.js` serves the room page at `/r/<id>`, the browser script at `/app.js`, local crypto modules under `/vendor/`, and health information at `/health`. WebSocket upgrades use `/ws/<id>`. The server checks the room path and, when an Origin header is supplied, compares its host with the request host. HTTP responses include a content security policy, no-store caching, and other defensive headers.

`RoomManager` maintains rooms in memory and broadcasts binary packets to every other session in the same room. Defaults are 100 rooms, 10 peers per room, a 30-minute inactivity timeout, a 4 MiB WebSocket payload limit, and an 8 MiB outgoing buffer limit per peer. A 30-second heartbeat detects unresponsive connections. The relay rejects text transfer messages and undersized binary packets; it cannot cryptographically authenticate ciphertext without the key.

`public/app.js` implements the actual transfer protocol:

- Encrypted control plaintext begins with byte `0`, followed by JSON for `file_offer` or `file_done`.
- Encrypted data plaintext begins with byte `1`, a 16-byte ASCII hexadecimal transfer ID, a four-byte big-endian chunk index, and up to 256 KiB of data.
- The whole plaintext packet is encrypted, including metadata and chunk identifiers.
- Receivers serialize asynchronous processing, validate offers, require sequential chunks of the expected length, and check byte and chunk totals before creating a download.

The browser caps each file at 64 MiB and active incoming transfers at four. It limits its receive queue to 8 MiB, expires stalled incoming transfers, and bounds retained download URLs by time, count, and total size. Sending waits when the WebSocket buffer exceeds 1 MiB and fails on a stalled or replaced connection. Sending is serialized through `sendQueue`.

The browser UI provides file input and drag-and-drop, transfer cards, progress, connection status, error messages, and a manual save link when automatic downloading is inconvenient. Untrusted filenames are assigned with `textContent` rather than interpolated as HTML.

### Verification

The first application commit already contains both native browser WebCrypto and the local `/vendor/aes.js` fallback when `crypto.subtle` is unavailable. This matters to chronology: fallback functionality was not first implemented on 15 September.

No test files are added in this commit. Its code supports the architecture described here; executable regression evidence begins in the next milestone.

### Outcome

termrent becomes a CLI-launched encrypted browser file exchange application. “Sent to relay” means the sender queued the encrypted transfer, not that another device saved the file. Browser reconnect behavior does not implement transfer resumption.

## 4. Making correctness and failure behavior testable

**6 September 2026, 16:42 — `ba1300c`**

**Changed files:** `eslint.config.js`, `scripts/check.js`, `playwright.config.js`, `test/core.test.js`, `test/e2e/transfer.spec.js`, `package.json`, `package-lock.json`

### Developer Request — reconstructed

Add repeatable checks for encryption compatibility, relay isolation, real downloads, and failure paths before extending the interface.

### AI Approach — reconstructed

Test observable boundaries. A crypto round trip in one implementation can miss interoperability problems; compare Node, WebCrypto, and the fallback implementation. A progress indicator can look successful while bytes are wrong; compare downloaded bytes. Test cleanup and rejection paths because a local server must release resources predictably.

### Implementation

The scripts establish `npm run check` as lint, build validation, Node tests, then Playwright tests. The “build” is deliberately a validation step: `scripts/check.js` checks JavaScript syntax in the listed top-level source/test directories, validates the offline HTML reference, and imports the server and crypto dependency. There is no transpiler or separate static type-check pipeline.

`test/core.test.js` covers cross-engine AES compatibility, empty input, tampered authentication tags, HTTP assets and headers, room isolation, binary forwarding, plaintext rejection, room limits, expiry, slow consumers, CLI validation, shutdown with an active socket, origin rejection, and oversized frames.

The initial browser suite covers exact bidirectional downloads, empty files, hostile-looking filenames rendered as text, invalid keys, no-peer errors, wrong-key failure, incomplete completion, simultaneous senders, and partial-transfer cleanup after disconnection. Tests force the fallback by disabling `window.crypto.subtle` and block nonlocal requests in the bidirectional-download scenario. Playwright runs Chromium, Firefox, and WebKit with one worker.

### Verification

The diff adds tests and tooling; it does not modify application source to fix a newly observed failure. The error scenarios are committed regression cases, not evidence of a specific earlier failed run. The original browser matrix has four scenarios per browser; terminal/browser interoperability is added later.

### Outcome

The project gains checks at cryptographic, transport, command-line, and browser boundaries. This establishes a practical foundation for later terminal work without inventing a historical red/green testing narrative.

## 5. Moving validation into CI

**9 September 2026, 20:26 — `fd0ae79`**

**Changed file:** `.github/workflows/check.yml`

### Developer Request — reconstructed

Run the repository checks consistently on changes and verify that the package can be assembled.

### AI Approach — reconstructed

Use the lockfile for installation and a Linux runner for a repeatable browser environment. Keep validation permissions narrow and include packaging and production-dependency checks.

### Implementation

The workflow runs on pushes and pull requests with read-only repository contents permission. It selects Node.js 22 on `ubuntu-latest`, runs `npm ci`, installs all three Playwright browsers with system dependencies, executes `npm run check`, runs `npm audit --omit=dev`, and checks package contents with `npm pack --dry-run`.

### Verification

The workflow is evidence of configured checks. Git alone does not establish successful Actions runs, a clean historical advisory report, or an npm release. No such results are claimed here.

### Outcome

Validation becomes part of the repository's delivery process, with no deployment or publishing step introduced.

## 6. Aligning documentation with implemented guarantees

**13 September 2026, 14:53 — `76de7a8`**

**Changed file:** `README.md`

### Developer Request — reconstructed

Make the README describe what users can actually do, what transfer success means, and where the encryption guarantees stop.

### AI Approach — reconstructed

Treat operational documentation as part of the interface. Explain resource limits and recovery, and separate file encryption from trust in the code serving that encryption. Correct early design language where it overstates the implementation.

### Implementation

The rewritten README explicitly identifies browser exchange launched from a terminal and states that no CLI-to-CLI transfer command exists at this point. It aligns the runtime requirement with Node.js 20.19 or newer and documents the 64 MiB limit, resend-after-interruption behavior, broadcast semantics, and lack of delivery acknowledgment.

It explains that the relay can observe room IDs, connection information, and encrypted frame sizes/timing. It also explains why unauthenticated HTTP delivery of JavaScript cannot protect against an active attacker or malicious serving host that replaces the client code. Trusted HTTPS is an external deployment option; the CLI does not provision certificates or configure a reverse proxy.

The historical README records a Firefox startup caveat on macOS 27, including the message “Could not find profile folder,” and recommends Linux CI or an appropriately permitted host. This is a documented environment issue, not an application fix in this commit.

### Verification

The diff is documentation-only. Its security and lifecycle statements can be compared with `createServer()`, `RoomManager`, and the browser transfer implementation. It also corrects the earlier implication that removing a fragment could undo prior screenshots, copied links, or other exposure.

### Outcome

The README becomes a more precise description of the working system and its limitations.

## 7. Improving presentation and explaining LAN crypto compatibility

**15 September 2026, 14:03 — `fe598bb`**

**Changed file:** `README.md`

### Developer Request — reconstructed

Make installation and the main workflow easier for a first-time user to find.

### AI Approach — reconstructed

Present a short feature overview, npx usage, local installation, options, and verification commands while retaining essential transfer limitations.

### Implementation

The README gains feature highlights and reorganized quick-start and workflow sections. It includes `npx termrent` and local clone/install instructions. This is a documentation improvement; the repository does not independently prove package availability in the npm registry.

### Verification and Outcome

Only `README.md` changes. The application behavior remains the same. Some detail from the previous technical README is condensed, so source and historical documentation remain necessary evidence for a full engineering record.

**15 September 2026, 15:20 — `4274acc`**

**Changed files:** `README.md`, `public/app.js`

### Developer Request — reconstructed

Explain why encryption works on ordinary LAN HTTP links when browser WebCrypto is unavailable, and make the threat model explicit.

### AI Approach — reconstructed

Describe the implemented dual-engine path and distinguish compatibility from transport integrity. Loading a local crypto module solves missing WebCrypto availability; it does not authenticate the HTTP-delivered application.

### Implementation

The README expands its discussion of WebCrypto, the locally served `@noble/ciphers` fallback, key lifetime, trusted LAN operation, and HTTPS deployment. The browser-file change updates the key-import comment to mention the fallback.

### Verification

Although the commit title says “add fallback,” its `public/app.js` diff changes comments only. The dependency existed in `faf82b3`, runtime fallback and local vendor serving existed in `136aa83`, and fallback coverage existed in `ba1300c`. No new crypto algorithm or runtime fallback is introduced here. The README's description of the dependency as audited is not a repository-provided audit report.

### Outcome

The public explanation catches up with existing behavior. Checking the actual diff prevents a misleading feature chronology.

## 8. Adding genuine native terminal transfers

**10 October 2026, 04:55 — `3d2e650`**

**Added files:** `lib/terminal-client.js`, `lib/terminal-ui.js`, `lib/discovery.js`, `test/terminal.test.js`, `test/desktop.test.js`

**Other changed files:** `bin/termrent.js`, `lib/server.js`, `public/app.js`, `public/index.html`, `test/e2e/transfer.spec.js`, `README.md`

### Developer Request — reconstructed

Let desktop users send and receive directly in the terminal while retaining phone/browser compatibility, local discovery, and the existing shared links.

### AI Approach — reconstructed

Implement a native peer on the existing protocol instead of creating a second transport. Separate transfer state from keyboard rendering and discovery. Preserve the web workflow for redirected input/output and explicitly handle terminal ownership during shutdown.

### Implementation

`TerminalClient` is an `EventEmitter` that reuses the Node AES helpers and browser-compatible offer/chunk/completion format. `parseShareUrl()` accepts validated HTTP(S) room links, extracts the key, and returns a WS(S) endpoint without the fragment. Credentials, query strings, invalid room paths, and invalid keys are rejected.

Native sending reads regular files in chunks, serializes outgoing files, and detects unexpectedly short reads. Receiving serializes packet processing, validates sequence and sizes, caps incoming transfers at four and files at 64 MiB, and clears partial state on errors or disconnects.

Saving is a distinct completion step. The client strips path components and terminal control characters from received names, writes a random exclusive `.part` file with mode `0600`, and uses a hard link to publish a completed file without replacing an existing path. Existing names receive numbered suffixes, and the temporary path is removed. Files are saved automatically but never executed by the application.

The CLI adds `--join`/`-j`, `--output-dir`, and `--web`. Native mode requires TTY input and output, raw-mode support, and a non-`dumb` terminal. Noninteractive execution retains the web relay; `--join` requires interactive mode. Starting with `--join` connects to an existing relay without starting a new local server.

The first TUI provides keyboard shortcuts, a file browser, path input, progress, nearby rooms, and a pairing-link screen. It uses raw mode and an alternate screen and restores terminal state during disposal. At this stage selecting a file can send immediately; the explicit review/confirmation sequence belongs to the next commit.

`NearbyRooms` validates mDNS service metadata and IP addresses, keeps at most 100 discovered entries, and requires a separately supplied key to join. Discovery failures leave shared-link pairing available. Joining from an already hosted session replaces the native client while the local relay remains running for its existing peers.

Presence gains `deviceCount` while preserving `count` as the number of sessions. The server groups local interfaces and loopback as one device and otherwise uses observed network addresses. This is an address-based estimate, not device authentication: NAT or proxy sharing can collapse multiple devices into one count. Transfer readiness still depends on sessions, allowing terminal/browser exchange on one computer.

### Verification

New Node tests cover native multi-chunk and empty transfers, collision-safe saving, path traversal handling, tampered packets, shared-link parsing, terminal restoration, discovery validation, picker interaction, and device/session counting. Playwright adds bidirectional native-client/browser byte comparisons with both WebCrypto and forced fallback.

The browser tests use local browser instances; a test name mentioning a mobile browser does not establish physical phone testing. Discovery tests inject a fake Bonjour implementation and do not establish multicast behavior on every network.

### Outcome

The project becomes a native terminal application with browser interoperability. It still uses a central local WebSocket relay for room traffic; the commit's “peer-to-peer” wording does not imply WebRTC or direct peer sockets.

## 9. Refining the terminal interface and guarding user actions

**10 October 2026, 06:14 — `fb250cd`**

**Changed files:** `lib/terminal-ui.js`, `bin/termrent.js`, `README.md`, `test/desktop.test.js`, `test/terminal.test.js`

**Added files:** `test/terminal-ui.test.js`, `test/ui-helpers.js`

### Developer Request — reconstructed

Make the terminal workflow discoverable, require deliberate confirmation before sending, support receive-folder selection, and make phone pairing work inside the interface.

### AI Approach — reconstructed

Model the UI as explicit interaction states. Keep selection separate from execution, retain context when pairing interrupts a send, and make failures recoverable. Avoid unnecessary terminal redraws and test the visible screen rather than assuming the last output write represents it.

### Implementation

The welcome screen introduces **Send files**, **Receive files**, **Connect a phone**, **Nearby devices**, and **Settings**, selectable by arrows, Enter, or number. Contextual help and a persistent footer explain navigation. Existing shortcuts remain available.

Sending now follows file selection, metadata review, destination selection, and final confirmation. A room must contain another session before sending. The confirmation explains that every other connected session receives the transfer; there is no individual-recipient targeting. If pairing or joining is required, the chosen file is retained and the workflow resumes.

Receive and Settings screens support existing writable folders through browsing or path input. The UI checks active incoming transfers before and after asynchronous folder validation, preventing a folder change while a receive is underway. `bin/termrent.js` now passes `client.directory` when replacing the client on room join, preserving the session's chosen folder rather than resetting to the original CLI argument.

Rendering compares the new frame with the previous one and writes only changed rows, clearing the screen when dimensions change. Progress includes byte counts, percentages, and average speed when enough time has elapsed. Short-terminal layouts reserve room for navigation and actionable feedback. `NO_COLOR` suppresses color styling; terminal cursor-control sequences remain necessary for the interactive interface.

Phone pairing now renders a QR symbol inside the TUI from the current full shared link. The renderer prioritizes a complete symbol, checks available rows and columns, and presents resize guidance or a link when it cannot fit. `v` switches between QR and link views; `--no-qr` disables QR generation. The CLI's introductory output is restricted to noninteractive mode so it does not interfere with the active UI.

The refactor also addresses concrete asynchronous and failure cases:

- Generation counters prevent completed file/folder lookups from reopening a screen after cancellation.
- Joining locks navigation while replacing the live client and removes listeners from the old client.
- Presence updates trigger rendering after the client receive queue, even when session count changes without a device-count status event.
- Ordinary status/error text redacts shared links and key-like strings; the intentional pairing view still displays the secret-bearing link.
- QR-generation and join failures produce recovery instructions; repeated disposal is harmless and removes input, resize, discovery, and client listeners.

### Verification

`test/ui-helpers.js` emulates the ANSI operations used by the application so tests inspect the accumulated visible screen. The new UI tests exercise menu navigation, context help, unchanged-frame suppression, short screens, confirmation, no-peer guards, folder validation, cancellation, send failure, QR failure, secret redaction, room joining, presence refresh, and listener cleanup.

`test/desktop.test.js` expands QR coverage to the full shared link, redraw stability, constrained sizes, the 24-row layout, link toggling, a changed room, and `--no-qr`. These assertions compare rendered symbols and generation inputs; they do not prove scanning with a physical camera.

`test/terminal.test.js` adds a guided-UI integration test that sends through a real `TerminalClient` and receives into the selected folder. This connects simulated keypresses to actual socket transfer and file contents rather than stopping at a mocked send callback.

### Outcome

The final recorded application revision provides a guided native terminal experience, deliberate sending, configurable receiving, and integrated phone pairing. The transfer client and encrypted wire format remain unchanged in this refactor. The before/after differences and tests establish the improvements; Git does not preserve the order of intermediate debugging attempts within the commit.

## Final architecture and evidence boundaries

At the development endpoint, responsibilities are divided as follows:

| Component | Responsibility |
| --- | --- |
| `bin/termrent.js` | Parse CLI arguments, choose native/web mode, start or join, advertise, and shut down |
| `lib/server.js` | Serve local assets, manage rooms and presence, enforce transport bounds, relay ciphertext |
| `lib/crypto-utils.js` | Generate keys/rooms, validate key encoding, encrypt and authenticate Node packets |
| `lib/terminal-client.js` | Native transfer protocol, queues, validation, progress events, safe completed-file saving |
| `lib/terminal-ui.js` | Raw keyboard interaction, workflow states, rendering, folder selection, pairing, restoration |
| `lib/discovery.js` | Validate, list, refresh, and release mDNS discovery resources |
| `public/app.js`, `public/index.html` | Browser crypto and transfers, file selection, download and error presentation |
| `test/`, `scripts/check.js`, CI workflow | Regression coverage and repeatable repository checks |

Several boundaries remain deliberate or unresolved at this revision. There are no transfer acknowledgments, resumable transfers, authenticated user identities, or individually targeted recipients. Native clients require restart or rejoin after disconnection. Receivers buffer complete files in memory before saving, so the per-file limit is not a total-process memory guarantee. A shared key grants participation to everyone holding it. The relay does not receive keys through the transfer protocol, but the hosting CLI generates a key and the same process can also run a native client; “the server never has the key” must be understood as a protocol/component boundary, not process isolation.

The final README's older Options block does not enumerate every newer terminal flag; `bin/termrent.js --help` and the opening native-transfer section provide those details. This record preserves that discrepancy instead of silently changing application documentation. No application source or pre-existing commit was changed to prepare this submission record.

## Verification performed while preparing this record

This section records fresh verification of the final application snapshot. It is not backdated evidence of tests executed during September or October development, and it does not extend the development ending date.

The repository was inspected with `git log --reverse`, commit statistics, targeted diffs, historical file reads, and current source/test inspection. All ten commit dates and changed-file attributions were checked. Particular attention was given to the README-only initial commit, the earlier presence of fallback crypto, the introduction of native transfers, and the final UI refactor.

- `npm run lint`: passed.
- `npm run build`: passed syntax, server-import, and offline-asset validation.
- `npm test`: all **21 tests passed** when run with local socket access. An initial sandboxed run could not bind loopback sockets (`listen EPERM`); rerunning with the necessary execution permission resolved those environment failures without source changes.
- `npm run test:e2e`: **12 passed, 6 failed**. All six Chromium cases and all six WebKit cases passed. Every Firefox case failed during browser startup with “Could not find profile folder,” before application assertions executed. This matches the symptom documented in the historical README, but this run alone does not establish its underlying cause. The full browser matrix is therefore not reported as passing.

No dependency audit, package publication, live GitHub Actions result, physical-phone scan, or real-network multicast test is claimed as part of this verification. The existing CI configuration retains those configured checks described above; fresh local results and historical coverage remain distinct.
