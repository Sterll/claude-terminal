# Run your own Claude Terminal server

One server gives your account everything the hosted one does: the same settings, skills and projects on every computer, and your sessions on your phone. It is free, and it cannot read what you sync: the key stays on your devices.

## Install

You need a Linux machine and a domain name that points to it.

```bash
curl -fsSL https://raw.githubusercontent.com/Sterll/claude-terminal/main/cloud/install.sh | sudo bash
```

It asks for the domain name and does the rest, HTTPS included. Then, in Claude Terminal, open **Devices**, enter the address and create your account in the page that opens. Do it right away: the first account closes sign-up.

The server updates itself every night to the latest release. Run the same command to update it now.

## Add your other devices

In **Devices**, choose **Add a device**. Scan the code with a phone, or copy the link and paste it in **Devices** on another computer. On an iPhone, the app you add to the home screen does not share the browser's sign-in: open it and paste a new phone link there.

The phone can notify you when a conversation waits for you and you are away from the computer: turn it on in the page's settings. On an iPhone, add the page to the home screen first.

To follow and answer the conversations of a computer from another one, turn on **Let my other computers drive this one** in **Devices**, on the computer to be driven.

Phones need HTTPS. Without a domain name, a private network such as Tailscale can provide it (`tailscale serve`).

## Already have a proxy?

When ports 80 and 443 are taken, the installer leaves HTTPS to you. Send your domain to `127.0.0.1:3800` and let WebSocket through. `nginx.conf.example` shows how. The proxy has to be the only way in: with `TRUST_PROXY=true` the server believes the address it announces.

## Everyday commands

| What | Command |
|---|---|
| List the accounts | `docker exec ct-cloud ct-server accounts` |
| Add someone | `docker exec ct-cloud ct-server add friend@example.com` |
| Change a forgotten password | `docker exec ct-cloud ct-server reset-password you@example.com` |
| Delete an account | `docker exec ct-cloud ct-server delete you@example.com --yes` |
| Read the logs | `docker logs ct-cloud` |

Settings live in `/opt/ct-cloud/cloud/.env`; `.env.example` explains each one. After a change: `cd /opt/ct-cloud/cloud && docker compose up -d`.

## Back up

Everything is in `/opt/ct-cloud/cloud/data`. Stop the server first, or copy the three `account.db*` files together. The content is encrypted, so a backup is useless without the recovery key Claude Terminal gave you: keep that one somewhere else.

## Coming from version 1

Run the install command again: most version 1 servers stopped updating on their own, because their update script lost the right to run. The server then starts with no account, since API keys are gone. Create yours from **Devices**, or here:

```bash
docker exec ct-cloud ct-server add you@example.com
```

Then update Claude Terminal and sign in from **Devices**. Each computer uploads what it has.

Claude sessions running on the server and project uploads are gone too. What was there is still on the disk, in `data/users`: copy what you need, then delete that folder.
