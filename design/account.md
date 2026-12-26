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
   disappearance waits for an answer. "Not in the list" is never enough to call
   something deleted: a source says what is here and cannot be read, or stays.
5. **The server is not believed.** Name, content and revision are sealed
   together, and a deletion is a sealed item too. It can hold things back; it
   cannot delete, alter, or pass an old version for a new one.
6. **A phone is not a computer.** It gets the key of the live link and a token
   that opens nothing else, so losing one does not give the synced content away.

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
WebCrypto: `remote-ui/js/link.js`.

## Signing in

1. The app asks `POST /v2/connect`, opens `/connect?code=` in the browser and
   polls `/v2/connect/finish` until the user is done there. The app never sees
   the password.
2. First device: it makes the key and shows the recovery key. Next devices by
   browser: they ask for the recovery key.
   The key is kept as a draft (`key-draft`) before the server names it, so a
   sign-in cut in the middle never leaves an account nobody can open.
3. The short way: `<server>/#pair=<code>.<account key>`, pasted on a second
   computer. The QR code is another link, `#phone=<code>.<link key>`: the server
   decides from the code which kind of device it lets in. Codes work once, for
   ten minutes; what sits after the `#` is never sent by a browser.

The phone's page comes from the server. One that was broken into could hand out
a page that keeps the link key, and drive a computer until the phone is removed.
It still could not read what is synced.

A plain `http` address is refused unless it is this machine, a private IP range,
`.local` or `.ts.net`. Browsers only offer WebCrypto over HTTPS, so phones need it.

## Sync

`SyncService` works on items, not files: one setting, one project, one skill, one
day of time. Each has a revision on the server; a write names the revision it
started from and is refused if another came first, then the later edit wins and
the other goes to the history. `src/main/utils/syncSources.js` is the one file
that knows how each kind is read and written.

What is easy to get wrong, and has a test in `cloud/tests/devices.test.cjs`:

- An item that could not be written stays in `inbox`, still sealed, and is not
  sent again until it is settled. `tried` marks a write that was started: what it
  left on disk may be half of each version and is never taken for an edit.
- A server restored from a backup shows a list shorter than what was read
  (`head`), or refuses a write from a newer revision. Everything is compared
  again (`recheck`) and what it lost is sent back.
- `fingerprint` leaves out what differs between computers without being an edit
  (a repository cloned over https here, over ssh there).
- Windows cannot say which scripts run: `cloud-modes.json` remembers it.

And per kind:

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

Inside, `m` is what `PhoneGuests.js` speaks, the same over the Wi-Fi with a PIN:

    computer { type: 'hello', data: { version, ... } }
    phone    { type: 'ask', data: { id, op, args } }
    computer { type: 'answer', data: { id, ok, result | code, error } }
    computer { type: 'event', data: { ev, data } }

`PeerHost.js` lists the operations, one list for phones and computers. `version`
changes when the page and the app no longer understand each other: the page
comes from the server and can be newer than the app, and says which to update.

A phone never sends back what it approves. It names the request and the
decision, and the computer answers from its own copy.

A phone's history does not stop where a conversation was summed up: `open` and
`history` go on into the sessions it continues, read from the note that opens
each one. Images are left out of what a phone receives and only counted. It asks
for each with `image`, small first, whole once it is opened.

## Notifications

The computer sends them itself, to the push service of the phone's browser
(`webPush.js`). The account's server takes no part in it, and the push service
sees who and when, never what: the text is encrypted for that one page. The
signing key is derived from the account key, so a subscription made with one
computer works for all of them.

They only leave while nobody is at the computer. The phone gives its sentences
along with its subscription, since its language is its own.

## One computer drives another

Same socket, same relay: the server already passes a sealed frame from one
device to another, so it needed no change. The rest differs from a phone:

- A key of its own, `peer`, derived from the account key. A phone holds the
  `link` key only, so it can neither read this nor pass for a computer.
- `PeerLink.js` is both ends at once, since each computer may drive the other.
  A guest says hi with a nonce, the host names the session, and both ways carry
  that name and a rising number.
- The driven computer decides. `drivable` is off by default, set on that
  computer only, never synced, and forgotten with the account. Allowing it
  means Claude can be told to do anything there, and the screen says so. A
  phone skips this: it was linked one by one, and for nothing else.
- It is the authority: the other one shows. A message goes through the tab over
  there as if typed in it, which keeps one owner for the queue, the sleep, the
  compaction and the account.
- Conversations are named by tab, never by path or session id. `PeerHost.js`
  lists what may be asked.
- The view is the ordinary `ChatView` over another `api`, which refuses what it
  was not taught. A second, simpler chat would have been wrong within a month.
- Opening in the middle of an answer needs what the transcript does not hold
  yet. The host keeps the events of the last messages and leaves out, by uuid,
  those already written.

Terminal tabs are not covered: driving them would be a remote shell, which
remote SSH projects already are.

## Payment

In the server (`cloud/src/billing.ts`), off until the three `STRIPE_*` variables
are set. An ended subscription stops sync and the link; nothing is deleted.

## Left out on purpose

- Conversations are not synced: they are large, tied to a machine's paths, and
  claude.ai/code already moves one from a machine to another.
- Hooks and plugins are not synced: both run code, and arriving on another
  machine by themselves is not something to do quietly.
