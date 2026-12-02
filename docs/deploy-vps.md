# Sailing Network on a VPS

From an empty server to the site online at `https://your-domain`. One server runs
everything: the app in a Docker container, and Caddy in front of it for https
(`compose.yaml`, `deploy/Caddyfile`).

**Not yet run on a real server.** No Docker on the PC this was written on. What was
tried instead is the same set of files the image holds (production dependencies only,
`server/`, `public/data`, `dist/`), started in production mode on an empty data folder:
seeds, sign-in, card images, the rules engine, a backup while it runs. The image build,
`compose.yaml` and the Caddyfile get their first real run on the server; the `image` job
in `.github/workflows/ci.yml` builds and starts the image when CI runs.

## What you need

- A VPS: Ubuntu 24.04 or Debian 12, 2 GB of RAM, 20 GB of disk. The disk holds the card
  images (666 MB), the database and its backups, and the Docker images.
- A domain, with an `A` record pointing at the server's address (and `AAAA` if the
  server has IPv6). Do this first: Caddy can get the certificate only once the name
  reaches the server.
- SSH access to the server, with a key.

Below, `SERVER` is the server's address and `play.example.com` the domain.

## 1. The server, once

```bash
apt update && apt upgrade -y
curl -fsSL https://get.docker.com | sh      # Docker Engine with the Compose plugin
docker compose version                      # must answer

ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443 && ufw enable
```

With 2 GB of RAM or less, add swap: building the site inside Docker needs memory, and
without it the build can be killed halfway.

```bash
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

## 2. The code and the data folder

The repo is private, so the server gets a key of its own that can only read it:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/sailing_deploy -N ""
cat ~/.ssh/sailing_deploy.pub
```

Add that line on GitHub: the repo, Settings, Deploy keys, Add deploy key (leave
"Allow write access" off). Then:

```bash
GIT_SSH_COMMAND="ssh -i ~/.ssh/sailing_deploy" git clone git@github.com:lilvins/Sailing-Network.git /srv/sailing/app
git -C /srv/sailing/app config core.sshCommand "ssh -i ~/.ssh/sailing_deploy"
mkdir -p /srv/sailing/data/cards
```

`/srv/sailing/data` is the one folder that must survive: `sailing.db`, `backups/`,
`cards/`. Everything else can be rebuilt from git.

## 3. The card images, from the PC

They are not in git. From the PC, in the folder of the repo (Git Bash):

```bash
tar -C public -cf - cards | ssh root@SERVER "tar -C /srv/sailing/data -xf -"
```

Then on the server, give the whole folder to the user the container runs as:

```bash
chown -R 1000:1000 /srv/sailing/data
ls /srv/sailing/data/cards | wc -l          # 2973
```

## 4. Settings

```bash
cd /srv/sailing/app
cp .env.example .env && chmod 600 .env
openssl rand -hex 32                        # a COOKIE_SECRET
nano .env
```

Fill in:

| Setting | Value |
|---|---|
| `SN_DOMAIN` | `play.example.com`, no `https://` |
| `COOKIE_SECRET` | the line `openssl` printed. Changing it later signs everyone out |
| `SN_OPERATOR`, `SN_CONTACT_EMAIL` | who runs the site: shown on Privacy and Terms |
| `SN_RANKED` | `open` to let people into the Duelist Pool; closed otherwise |
| `SN_PUBLIC_URL` | `https://play.example.com`, needed only with email |
| `RESEND_API_KEY`, `SN_MAIL_FROM` | only if the site sends email (both, or neither) |

`SN_DB_PATH`, `SN_CARDS_DIR` and `TRUST_PROXY` are set by `compose.yaml`; what `.env`
says for them is ignored.

## 5. Start

```bash
docker compose up -d --build
docker compose ps                           # app: healthy, caddy: running
docker compose logs -f app
```

The first build takes a few minutes. Then, once, on the new empty database:

```bash
docker compose exec app node server/seed-cards.mjs

read -rsp "Admin password: " ADMIN_PASSWORD && export ADMIN_PASSWORD
docker compose exec -e ADMIN_EMAIL=you@example.com -e ADMIN_USERNAME=you -e ADMIN_PASSWORD app node server/seed-admin.mjs
unset ADMIN_PASSWORD
```

Typed that way the password is never shown, and stays out of `.env` and of the shell's
history.

Never copy a development `sailing.db` to the server: it holds demo accounts with a
public password, bots and made-up games.

## 6. Check

- `https://play.example.com/api/health` answers `{"ok":true}`.
- The site opens, with the padlock, and a card shows its picture in the deck builder.
- The admin signs in; the Admin page lists one account.
- From a phone, on mobile data.

## 7. Backups

A copy every night, the newest 14 kept, in `/srv/sailing/data/backups`:

```bash
crontab -e
# add:
15 4 * * * cd /srv/sailing/app && docker compose exec -T app node server/backup.mjs >> /var/log/sailing-backup.log 2>&1
```

`server/backup.mjs` asks SQLite for the copy and checks it: copying `sailing.db` by
hand while the server writes can give a broken file.

Those copies are on the same disk as the database. They undo a bad update or a
mistake, not the loss of the server: turn on the provider's snapshots, or pull the
latest copy to the PC now and then:

```bash
scp "root@SERVER:/srv/sailing/data/backups/$(ssh root@SERVER 'ls /srv/sailing/data/backups | tail -1')" .
```

To go back to a copy:

```bash
cd /srv/sailing/app && docker compose stop app
cd /srv/sailing/data
cp backups/sailing-YYYYMMDD-HHMMSS.db sailing.db && rm -f sailing.db-wal sailing.db-shm
chown 1000:1000 sailing.db
cd /srv/sailing/app && docker compose start app
```

## 8. Updating the site

```bash
cd /srv/sailing/app
docker compose exec -T app node server/backup.mjs
git pull
docker compose up -d --build
```

The site is down for a few seconds while the container restarts. Games in progress
end: friend tables and ranked tables live in the memory of the process. After new card
data, run `seed-cards.mjs` again; new card images go into `/srv/sailing/data/cards`.

## If something is wrong

| What you see | Why |
|---|---|
| The build stops with "Killed" | not enough memory: add the swap of step 1 |
| `SN_CARDS_DIR does not exist` in the app's log | `/srv/sailing/data/cards` is missing |
| `SQLITE_CANTOPEN` or "permission denied" on `/data` | the folder is not owned by user 1000 (step 3) |
| `Set SN_DOMAIN in .env` | `.env` is missing, or has no `SN_DOMAIN` |
| The browser warns about the certificate | the domain does not reach this server yet, or ports 80 and 443 are closed: `docker compose logs caddy` |
| Sign-in works, then the site forgets you | the site was opened over plain `http`: the cookie is https-only |
