# One account, one server

Status: built. The hosted server is not open yet (`HOSTED_SERVER` in
`src/main/ipc/cloud.ipc.js` is null), so the app offers the user's own server.

## Why

Version 1 had a relay, a cloud, a local remote and claude.ai side by side: three
tabs, API keys, a PIN, twelve sync checkboxes, per-item lists, conflicts to
settle by hand, and Claude sessions running on the server. Three flaws came with
it: the persistent PIN was synced to the relay, the GitHub token of a cloned
project stayed in the server's `.git/config`, and the relay read everything.

Now there is one account, one server (hosted or the user's own, same code), and
one screen.

## Rules that must hold

1. **The server reads nothing.** Item content, item names and phone messages are
   sealed on the device. It sees item ids (an HMAC), sizes, dates, device names
   and the email address.
2. **No Claude credential ever leaves the machine**, and nothing runs Claude on
   the server. Beyond the risk, Anthropic does not let a third party route
   requests through a subscription or hold its credentials.
3. **What belongs to a machine stays there**: paths, shell, ports, hooks,
   permissions, accounts, secrets. `src/shared/synced-settings.js` lists what
   travels; a new setting stays local until someone decides, and a test fails
   until it is in one of the two lists.
4. **A sync never destroys silently.** What it replaces goes to the history, an
   edit beats a deletion, an unreadable file is not an empty one, and a mass
   disappearance waits for an answer.

## Keys

- Account key: 16 random bytes, made on the first device, kept in the system's
  credential store beside the device token.
- HKDF-SHA256 derives one key per use (`sync`, `link`, `key-id`, `item-id`).
- A box is AES-256-GCM: base64 of iv (12), ciphertext, tag (16). The first
  plaintext byte says whether the rest is gzip. The context (item id, or sender
  and receiver) is authenticated, so a box moved elsewhere does not open.
- The server keeps `key-id`, so a second device can check the key it was given.
- The recovery key is the account key in base32 with a checksum. Nobody can
  reset it: a password reset gives the account back, not its content.

Format: `src/shared/cloud-crypto.js`. The phone opens the same boxes with
WebCrypto: `remote-ui/link.js`.

## Signing in

1. The app asks `POST /v2/connect`, opens `/connect?code=` in the browser and
   polls `/v2/connect/finish` until the user is done there. The app never sees
   the password.
2. First device: it makes the key and shows the recovery key. Next devices by
   browser: they ask for the recovery key.
3. The short way: `<server>/#pair=<code>.<key>`. The code works once for ten
   minutes; the key sits after the `#`, which a browser never sends. The same
   link is the phone's QR code and what a second computer pastes.

A plain `http` address is refused unless it is this machine, a private IP range,
`.local` or `.ts.net`. Browsers only offer WebCrypto over HTTPS, so phones need it.

## Sync

`SyncService` works on items, not files: one setting, one project, one skill, one
day of time. Each has a revision on the server; a write names the revision it
started from and is refused if another came first, then the later edit wins and
the other goes to the history. `src/main/utils/syncSources.js` is the one file
that knows how each kind is read and written.

- A project waits in `cloud-projects.json` until it has a folder here.
- Settings are applied by the renderer, which owns `settings.json` in memory, and
  acknowledged (`cloud:apply-settings`, `settingsApplied`).
- Time is one item per machine and per day, written by that machine only.
  Others' days sit in `time-devices.json` and are added up, never saved as own.

## The live link

One WebSocket at `/relay` (the path version 1 used, so existing proxies let it
through). The token travels in the first frame, not in the URL. Between a phone
and a computer everything is sealed, and since a dishonest server could replay a
frame, "allow" included, both ways carry a session and a rising number:

    phone    { hi: nonce }
    computer { hello: nonce, sid, epoch, n }
    phone    { sid, n, m: { type, data } }
    computer { epoch, n, m }          (or { again: true }: say hi again)

`ACCOUNT_PHONE_TYPES` in `RemoteServer.js` lists what a phone may ask.

## Payment

In the server (`cloud/src/billing.ts`), off until the three `STRIPE_*` variables
are set. An ended subscription stops sync and the link; nothing is deleted.

## Left out on purpose

- Conversations are not synced: they are large, tied to a machine's paths, and
  claude.ai/code already moves one from a machine to another.
- Hooks and plugins are not synced: both run code, and arriving on another
  machine by themselves is not something to do quietly.
