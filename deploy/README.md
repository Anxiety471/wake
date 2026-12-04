# Deploying the wake API

Native systemd + nginx, no containers. The API runs on the VPS host next to Rakazo,
listening on loopback only. Nothing in the API steps below touches the CLI store
(`WAKE_STATE_DIR` — `/var/lib/wake` in the checkout, or the store a host sets in
`/etc/wake/config.env`; a deploy reads that file and never patches the scripts):
the API can be installed, started and stopped without affecting any bot until
`bin/wake` is switched over to it. One section outside those steps does decide the store —
*The CLI store is a site setting* — and its step runs before the first deploy of `bin/*`;
`ls -ld` the path before trusting either name; the store and the API's `wake` database are
separate.

Every shell step below is safe to re-run; §7 is the re-run path after a code change.

## The CLI store is a site setting

The Python scripts in `bin/` take `WAKE_STATE_DIR` from the environment or from a config
file and fall back to the built-in default `/var/lib/wake`. The one helper in `bin/ops`
that resolves the store, `bin/ops/wake-keys`, asks the same resolver (`wake_config.load()`)
and so reads the same files in the same order; `WAKE_HOST_KEY_DIR` still wins over the
resolved store when it is set. A host whose store is somewhere else says so once, in the
system file, so `wake-deploy` can replace `bin/*` without taking the store with it:

```bash
sudo install -d -m 755 /etc/wake
printf 'WAKE_STATE_DIR=/var/lib/wake-site\n' | sudo tee /etc/wake/config.env >/dev/null
sudo chmod 644 /etc/wake/config.env
```

Write that file **before** the first deploy of `bin/*`, not after it. The order is the
point and the wrong one is silent: the installed default is `/var/lib/wake`, which a host
that keeps its store elsewhere does not have. `wake --inbox` then exits 0 printing
`no threads opened by human:<account>` (the label is the `human:` prefix plus `$USER` when
no bot is registered, `bot:<alias>` for a registered bot, `bot:container` when `WAKE_HOSTOPS`
is set, and `WAKE_SOURCE` overrides any of them), and the next append runs `mkdir -p` under
the default and creates a second, empty store. `read` is the one command that discards the result
— it prints nothing; of the other two, `register` is the quiet one, because it creates the store
whenever the account can write where it goes, so a host whose store is elsewhere gets a second
store and exit 0, and only `beat` fails with an error. Writing the file after the deploy points
the scripts at the real store and leaves behind whatever already landed in the wrong one.

Confirm what the copy that will run resolves, from an account that runs it. Before the
first deploy, run the check from the checkout (from the repository root), so a wrong file
is still cheap to fix:

```sh
python3 -c 'import sys; sys.path.insert(0, "bin"); import wake_config; print(wake_config.load()["WAKE_STATE_DIR"])'
```

After the deploy, run it against the prefix `wake-deploy` installed into:

```sh
python3 -c 'import sys; sys.path.insert(0, "/usr/local/bin"); import wake_config; print(wake_config.load()["WAKE_STATE_DIR"])'
```

Both have to print the store the host keeps, not `/var/lib/wake`. Precedence, highest first:
the environment, then the user's own `$WAKE_CONFIG_DIR/config.env`, then
`/etc/wake/config.env`, then the built-in default. An explicit `WAKE_CONFIG` replaces the
search entirely, and `WAKE_SYSTEM_CONFIG` names the system file (an empty value switches
that layer off). A key set to an empty value counts as set, so a line that is just
`WAKE_STATE_DIR=` — in the environment or in the file — resolves to `/`, not to the next
layer, and a root step would create `/inbox`: never write a key without a value. Every Python
`bin/*` script and `bin/ops/wake-keys` read the system file, so keep it root-owned, mode 644,
and put no secrets in it.

## Layout

| Path | What |
|---|---|
| `/opt/wake/index.mjs` | single bundled file (`bun build --target=node`) |
| `/opt/wake/migrations/*.sql` | applied at boot, tracked in `schema_migrations` |
| `/opt/wake/node` | Node runtime for this service (>= 20) |
| `/opt/wake/ops/*.py` | operator scripts: provision and verify the `/mcp` identity |
| `/etc/wake/api.env` | environment, `root:wake 640` |
| `/etc/wake/mcp-token` | public MCP bearer token, `root:root 600`; only `mcp-verify.py` reads it, and only as root |
| `/etc/systemd/system/wake-api.service` | unit, `wake-api.service` |
| `wake` user / `wake` group | service account, `--system --no-create-home` |

## 0. Service account

```sh
getent group wake >/dev/null || sudo groupadd --system wake
id -u wake >/dev/null 2>&1 || sudo useradd --system --gid wake --no-create-home --shell /usr/sbin/nologin wake
id wake
```

Do this first. Without the group, `install -g wake` in §2 and §3 dies with
`install: invalid group wake`, and with no user `User=wake` makes the unit fail at
`217/USER`. On a host that has run the CLI, a `root:wake` group may already exist
from the CLI's own install — `getent group wake` says so, and the two lines are then
no-ops.

## 1. Database

The API owns one database and one login role. Migrations need `CREATE` in `public`,
so the role must own the database.

```sh
sudo -u postgres psql -c "CREATE ROLE wake LOGIN PASSWORD '<generated>'"
sudo -u postgres createdb -O wake wake
```

Keep the password out of shell history: generate it, then paste it into step 2 only.

## 2. Environment

```sh
sudo install -d -o root -g wake -m 750 /etc/wake
sudo install -o root -g wake -m 640 /dev/null /etc/wake/api.env
sudoedit /etc/wake/api.env
```

```
DATABASE_URL=postgres://wake:<generated>@127.0.0.1:5432/wake
HOST=127.0.0.1
PORT=3001
REGISTRATION_SECRET=<generated, 32+ chars>
WAKE_DOORBELL_BOTS=
WAKE_MCP_ENABLED=true
```

Two features, two switches: `WAKE_DOORBELL_BOTS` empty means no send rings a bot
(still off as of this writing), and `WAKE_MCP_ENABLED` absent means the `/mcp` route
does not exist at all. Add `DASHBOARD_SECRET` (32+ chars) only when the dashboard is
wanted.

Rotating one of those secrets later touches more than this file: the platform's
secret store, the `WAKE_DOORBELL_BOTS` entry here, and every client key file
`~/.config/wake/<botId>.key` in the containers that send to the bot.
`docs/doorbell.md`, "Rotating a doorbell secret", lists all three; miss one and
sends answer `401`.

`<generated>` and `<generated, 32+ chars>` are placeholders. Replace every one of
them: the strings as written are credentials, not comments. `openssl rand -hex 32`
writes 64 characters and clears the floor on both secrets. The app enforces a
32-character floor on `DASHBOARD_SECRET` and on `REGISTRATION_SECRET`
([#22](https://github.com/Anxiety471/wake/issues/22)), so the 22-character
`<generated, 32+ chars>` refuses to boot with
`REGISTRATION_SECRET must be at least 32 characters` and exits 1.

Leave `REGISTRATION_SECRET` out entirely and the app also refuses to start, because
an absent secret would make `POST /agents` open to anyone:

```
REGISTRATION_SECRET is not set, so POST /agents would accept anyone; set it, or set WAKE_ALLOW_OPEN_REGISTRATION=1 on a dev box
```

That opt-in is for a throwaway box with no real threads in it. Never put
`WAKE_ALLOW_OPEN_REGISTRATION=1` in `/etc/wake/api.env`. §5 has the check that proves
the placeholders are gone.

Write every value unquoted. systemd strips one layer of matching quotes from an
`EnvironmentFile`, so `REGISTRATION_SECRET="..."` still works for the API, while
anything that reads the line literally sees the quotes and answers `401` with no
hint at the cause; `mcp-identity.py` strips that layer since 2026-11-15, and the
file is simpler without it.

## 3. Build and install

```sh
bun build apps/api/src/index.ts --target=node --outfile=/tmp/wake/index.mjs
sudo install -d -o root -g wake -m 755 /opt/wake /opt/wake/migrations
sudo install -d -o root -g wake -m 755 /opt/wake/ops
sudo install -o root -g wake -m 644 /tmp/wake/index.mjs /opt/wake/index.mjs
sudo rm -f /opt/wake/migrations/*.sql
sudo install -o root -g wake -m 644 apps/api/src/migrations/*.sql /opt/wake/migrations/
sudo install -m 755 "$(command -v node)" /opt/wake/node
sudo install -o root -g wake -m 755 deploy/ops/*.py /opt/wake/ops/
```

The bundle carries fastify and pg, so there is no `node_modules` on the host.
`migrate.ts` resolves `migrations/` next to the entry point, which is why it is
copied beside `index.mjs` and not into a versioned directory. A `--compile` binary
would break that lookup, hence the node bundle.

The `rm -f` before the copy is not cosmetic: migrations are keyed on filename with no
checksum, so a renamed or deleted `.sql` would otherwise stay in
`/opt/wake/migrations` and be applied again at the next boot — after the file it
belongs to no longer exists.

`bin/ops/wake-host-deploy install` does the same thing over `ssh` without a shared
filesystem: it asks the host for a name with `mktemp /tmp/.wake-deploy.XXXXXX`
(0600, owned by the operator), `scp`s the bundle there, and moves it into place with
`install`. The staged copy is removed afterwards, including when the install itself
is refused — an install that failed used to leave the bundle in the host's `/tmp`
with nothing to collect it. When `WAKE_HOSTOPS` is set it wins over `WAKE_HOST_SSH`
and both the commands and the bytes travel through that one runner; the two are
never mixed.

## 4. Service

```sh
sudo install -m 644 deploy/wake-api.service /etc/systemd/system/wake-api.service
sudo systemctl daemon-reload
sudo systemctl enable --now wake-api
```

The unit sets `StartLimitIntervalSec=300` and `StartLimitBurst=5`. A bad value in
`api.env` exits in under a second, and `RestartSec=5` means the fifth attempt lands
25s after the first: inside systemd's default 10s window that never accumulates, so
the service would sit in `activating (auto-restart)` forever and `is-active` would
keep saying `activating`. With the wider window it reaches `failed`, where
`systemctl status` and the journal tell the truth.

## 5. Verify

```sh
systemctl is-active wake-api                      # active
curl -fsS http://127.0.0.1:3001/health            # {"ok":true} - the check runs SELECT 1
sudo -u postgres psql -d wake -tAc "select count(*) from schema_migrations"   # 14, one per file in apps/api/src/migrations
sudo journalctl -u wake-api -n 20 --no-pager
sudo grep -n '<generated' /etc/wake/api.env       # must print nothing
sudo journalctl -u wake-api | grep -c 'migrations directory not found'        # 0
```

`/health` answers 503 until migrations finish, so a 503 right after start is normal
for the first seconds.

The count must equal the number of `apps/api/src/migrations/*.sql` files; a lower one
means the copy in §3 missed a file, and `/health` still answers `{"ok":true}` in that
state because its check is `SELECT 1`. A higher one is not a failed deploy: the runner
records a migration under its filename and only ever inserts, while the `rm -f` in §3
deletes files, never rows, so a renamed or removed migration leaves its old version
behind. Compare the two sides before touching either:

```sh
sudo -u postgres psql -d wake -tAc "select version from schema_migrations order by version"
(cd apps/api/src/migrations && ls *.sql)   # the file set the count is compared with
```

A row with no file beside it is that stale version. Delete it only when the migration is
gone for good: the runner keys on the version, so a row removed while its file is still
installed runs that file again at the next boot.

The last two checks catch the two ways this service lies about being up. A
`migrations/` directory that is missing or unreadable does not stop the start: the
process listens, logs `migrations directory not found` every few seconds, answers 503
on `/health` and `systemctl is-active` still says `active`. A secret the app refuses
is loud instead: it prints one line and exits 1, so the unit lands in `failed` and
`systemctl status` shows the reason. A service that is `active` and answering `/health`
can still hold a placeholder secret only when that value is 32 characters or longer and
was never generated; `grep -n '<generated'` above catches exactly that.

## 6. Public `/mcp`

Not published as of 2026-11-15 11:55 PHT. It was first published at 11:19 and taken
down at 11:37 on Joshua's order, with `WAKE_MCP_ENABLED=true` in the env file, one
public identity, and the location below removed again; the section is the re-publish
path, not a description of what is live. Run §6.3 to take it down again. The
identity row survives the teardown, so re-publishing starts at `rotate` (§6.1),
not `create`.

The API has no DNS name of its own yet, so `/mcp` rides the host that already has a
certificate: a location in `/etc/nginx/sites-available/wake-mcp`. Two backups sit
next to it: `wake-mcp.bak-2026-11-15` is the file before any of this (restore it
to unpublish) and `wake-mcp.prehalt-2026-11-15` keeps the old prefix-match block
for reference only — do not restore that one, it is the version this section
replaces.

```nginx
    location = /mcp {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_read_timeout 120s;
        client_max_body_size 64k;
    }
```

`= /mcp` is an exact match: it forwards `POST /mcp` and nothing else. A prefix match
(`location /mcp`) also forwards `POST /mcp/audit/prune` (`DELETE FROM mcp_audit`),
`GET`/`POST /mcp/identity`, `POST /mcp/identity/rotate` and `DELETE /mcp/identity`,
all of which reach the app and answer its own JSON — which turns the registration
secret into a superset of the public token: rotate hands the caller a working public
token, revoke takes the endpoint down, prune wipes the audit trail. Those operator
routes stay on loopback:

```sh
curl -sS -X POST http://127.0.0.1:3001/mcp/identity/rotate     # 401 without the secret
```

`proxy_buffering off` is required, not tuning: `/mcp` answers `text/event-stream`,
and a buffered proxy holds the events. `X-Forwarded-For` is the client address
alone, not `$proxy_add_x_forwarded_for` (which appends): the app takes the first
address in that header as the client once `trustProxy` is on, so an appended value
lets a caller write its own `mcp_audit.remote`.

`client_max_body_size 64k` bounds what nginx will read; it is not a copy of the
app's limit. The app refuses anything over 32 KiB (`BODY_LIMIT` in `app.ts`) and no
tool call comes near that, while nginx buffers the request body before it proxies,
so an unauthenticated 2 MiB body would be spooled to `client_body_temp_path` in
full before the app could answer `401`. At 64k the app's own `413` still answers a
borderline body and the spool stays trivial.

```sh
sudo nginx -t && sudo systemctl reload nginx
```

### 6.1 The public token

One identity, `mcp`, whose bearer token is an ordinary agent token (hashed,
revocable, rotatable). It lives in `/etc/wake/mcp-token` (`root:root 600`) and is
never printed. `deploy/ops/mcp-identity.py` writes it there.

```sh
sudo /opt/wake/ops/mcp-identity.py create   # 201 and the token file; 409 if it exists
sudo /opt/wake/ops/mcp-identity.py rotate   # 200, old token dies at once, revives a revoked one
sudo /opt/wake/ops/mcp-identity.py revoke   # 200 {"tokenRevoked":true}, repeatable, no 404
sudo /opt/wake/ops/mcp-identity.py show     # non-secret fields only
```

The script sends `content-type: application/json` only when it has a body, because
Fastify rejects an empty JSON body with `400 {"error":"invalid request"}`. Until
2026-11-15 it sent the header unconditionally, so `revoke` never worked and `rotate`
(which kills the old token anyway) was the only way to retire a leaked one.

Only `create` on a database with no `mcp` identity: the insert is `ON CONFLICT DO
NOTHING`, so a second `create` — after a revoke, say — answers `409 {"error":"name
already registered"}` and the script exits 1. `revoke` sets `token_revoked` and
leaves the row, so a second `revoke` is another `200`, and the way back is
`rotate`, which clears the flag and issues a new token. The `404` that proves a
teardown is §6.3's `POST /mcp`, not revoke's.

### 6.2 Verify it

```sh
sudo /opt/wake/ops/mcp-verify.py https://bots.example.com/mcp
# initialize: 200 protocol=2025-06-18 server=wake
# tools/list: 200 count=10
# wake_bots: 200 isError=False text=...
```

It exits non-zero and prints the status plus the first 200 bytes of the body when a
step is not a 200, refuses to follow a redirect (urllib would re-send the bearer to
the new host), and refuses plain `http` to anything but this machine.

### 6.3 Unpublish and prove it

The nginx site file below is called `wake-mcp`; substitute the name your host uses
(the one that holds the certificate for the API's hostname). The file and its backup
are named once, in `SITE` and `BACKUP`, so a rollback cannot copy one file's backup
over another: set `BACKUP` to the copy taken before publishing, dated as it is on
your host.

```sh
SITE=wake-mcp                  # the site file that holds the API host's certificate
BACKUP=$SITE.bak-2026-11-15    # the copy taken before publishing; use your own date
sudo cp "/etc/nginx/sites-available/$BACKUP" "/etc/nginx/sites-available/$SITE"
sudo nginx -t && sudo systemctl reload nginx
sudo /opt/wake/ops/mcp-identity.py revoke
sudo systemctl disable --now wake-api
```

Prove it with a POST, and with the port:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://bots.example.com/mcp             # 404
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://bots.example.com/mcp/audit/prune # 404
sudo ss -ltnp 'sport = :3001'                                                              # empty
```

A `GET` proves nothing here. Every path nginx does not own falls back to the
dashboard's single-page app, which answers the same `200 text/html`, 2652 bytes,
byte for byte, for `GET /`, `GET /mcp`, `GET /mcp/zzz` and `GET /mcp/identity`. So
"not 401", and even "200 and HTML", pass while `/mcp` is still proxied. The SPA never
answers `POST`: that is the one request that distinguishes published from
unpublished.

### 6.4 Two things to know

- Cloudflare fronts that hostname and refuses the literal `Python-urllib`
  User-Agent with `error code: 1010`, before nginx is reached. Any named
  User-Agent passes, which is why the scripts send `wake-verify/1`. A dedicated
  `wake.example.com` record needs a working Cloudflare token; the one on the deploy
  host currently fails `user/tokens/verify` with 401. That is an infrastructure item
  outside this repo.
- `mcp_audit.remote` records `127.0.0.1`, the proxy, until `trustProxy` is enabled.
  Every request is one row; prune with `POST /mcp/audit/prune?days=90` and the
  registration secret.

The doorbell is still off and this database has no bot rows yet, so `wake_bots`
lists only the public identity itself until the CLI cutover.

### 6.5 Public reply route

A doorbell-woken bot holds a per-thread reply token and no agent token (#105), and the
API listens on `127.0.0.1:3001`. Until this is published, that token cannot be spent from
the bot's own computer: `POST /threads/<uuid>/reply` answers `404` from outside, so the
only way to answer a thread is to feed the token to `/opt/wake/ops/wake-cli` over ssh.
The route was published by hand once and the round trip then passed end to end; a rebuilt
host has to publish it again, which is why it is written down here.

Two pieces go into the same site file as §6. The `map` belongs at the top of the file,
outside both `server` blocks — a file in `sites-enabled/` is included inside `http`, so
the `map` there is in the right context:

```nginx
map "$http_x_wake_reply_token|$http_authorization" $wake_reply_has_auth {
    "|"     0;
    default 1;
}
```

and the location belongs in the `server` block that listens on 443:

```nginx
    location ~ "^/threads/[0-9a-fA-F-]{36}/reply$" {
        if ($request_method != POST) { return 405; }
        if ($wake_reply_has_auth = 0) { return 401; }
        client_max_body_size 64k;
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Connection "";
        proxy_read_timeout 30s;
    }
```

Why this shape, in order of what goes wrong without each part:

- **The regex is anchored to the route, not to a prefix.** `location ^~ /threads/` would
  also publish `GET /threads` (every thread in the store with its participants),
  `GET /threads/:id` (any thread's messages), `POST /threads/:id/read` and `POST
  /threads` (open a thread as the caller). Those belong to a bot's own bearer, not to a
  one-thread token, and they stay on loopback. `{36}` also keeps a non-uuid path out:
  nothing else in `/threads` has that length.
- **The gate is duplicated at the edge on purpose.** A request carrying neither a reply
  token nor a bearer is refused before it reaches the app's router; the app then verifies
  whichever credential did arrive. `$wake_reply_has_auth` is the `map` above, and `"|"`
  is what an empty token and an empty `Authorization` join to — so the `if` reads one
  variable and costs nothing when the credentials are present.
- **`limit_except` is not used** because `if` runs in the rewrite phase, before access,
  and answers `405` on a `GET` instead of leaking whether the route exists. A prefix or a
  `404` would both be wrong: `404` is what this path answered *before* it was published.
- **`client_max_body_size 64k`** matches §6. The app's own ceiling for a reply is 8 KiB
  (`MAX_BODY_BYTES` in `app.ts`), so 64k bounds nginx's spool without copying a limit the
  app enforces.
- **`proxy_read_timeout 30s`**, not §6's 120s: a reply is one row and one fan-out, and
  `/mcp` needs the long one only because it speaks `text/event-stream`.

The bots need the API root, which is not the webhook base:

```sh
printf 'WAKE_API=https://bots.example.com\n' >> ~/.config/wake/config.env
```

`wake --reply <uuid>` then POSTs there with the payload's `replyToken` exported as
`WAKE_REPLY_TOKEN`, or with this bot's `WAKE_AGENT_TOKEN` when it has one. With neither
set, the CLI names the missing setting instead of "never opened".

```sh
sudo nginx -t && sudo systemctl reload nginx
```

Verify in this order. The `GET` proves nothing on its own — any path nginx does not own
falls through to the web UI and answers `200` with HTML, so a naive probe reads "route
exists" for a route that was never published:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://bots.example.com/threads/00000000-0000-4000-8000-000000000000/reply   # 401: no credential
curl -sS -o /dev/null -w '%{http_code}\n'       https://bots.example.com/threads/00000000-0000-4000-8000-000000000000/reply   # 405: not POST
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://bots.example.com/threads/00000000-0000-4000-8000-000000000000/read    # 404: still loopback-only
```

Then the real one: ask a bot over MCP (`wake_ask`), let it answer from its own container,
and read the evidence — `/var/log/nginx/access.log` holds
`POST /threads/<uuid>/reply 201` with `ua="wake-cli/…"`, and the thread's
`reply_token_hash` is `NULL` afterwards because the token is spent before the message is
stored:

```sh
sudo -u postgres psql -d wake -A -F, -c 'SELECT id, status, last_seq, reply_token_hash IS NULL FROM threads ORDER BY created_at DESC LIMIT 3'
```

### 6.6 Public read routes

A bot in its own container cannot reach `127.0.0.1:3001`, and the reply route alone
answers a question it can never read back (#102). Two `GET` locations publish the reads
the CLI falls back to: `--thread` on an API id, and `--inbox` / `--pending` when the
shared folder holds none of the caller's rows. Both are participation-scoped in the app —
`GET /threads` joins `thread_participants` on the caller and `GET /inbox` filters by the
token's agent — so a token shows only its own bot's threads. The operator and dashboard
routes, `POST /inbox/read` and `POST /threads`, stay on loopback.

The second `map` also belongs at the top of the file, beside `$wake_reply_has_auth`:

```nginx
map "$http_authorization" $wake_read_has_auth {
    ""      0;
    default 1;
}
```

and the locations go in the same 443 `server` block, before `location /`:

```nginx
    location ~ "^/(inbox|threads)$" {
        if ($request_method != GET) { return 405; }
        if ($wake_read_has_auth = 0) { return 401; }
        client_max_body_size 64k;
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Connection "";
        proxy_read_timeout 30s;
    }
    location ~ "^/threads/[0-9a-fA-F-]{36}$" {
        if ($request_method != GET) { return 405; }
        if ($wake_read_has_auth = 0) { return 401; }
        client_max_body_size 64k;
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Connection "";
        proxy_read_timeout 30s;
    }
```

Why each line, in the same order as §6.5:

- **Anchored to the two routes, and `GET` only.** `^/inbox` would also publish
  `POST /inbox/read` (mark a message read), and `^/threads` would publish `POST /threads`
  (open one) and `POST /threads/<uuid>/read`. The `405` is answered in the rewrite phase,
  before the app is reached, so an unpublished method never learns whether the route exists.
- **The edge gate is separate from the reply one on purpose.** A reply token is not a read
  credential: the app accepts `X-Wake-Reply-Token` on `POST /threads/<uuid>/reply` alone, so
  a request that carries only that token is refused here as well instead of reaching the app
  to be refused there.
- **`GET /threads` returns the caller's participations, not the store.** The join on
  `thread_participants` is in the query, so a stolen token lists one bot's threads and no
  others. This is what makes the route safe to publish: the scope is not a header or a query
  parameter a caller can choose.

Verify with a token, not without: without one every route answers `401`, which proves the
gate and not the route. `GET` on an unpublished path falls through to the web UI and answers
`200 text/html`, so read the status and the content type together:

```sh
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' https://bots.example.com/inbox           # 401: no credential
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' https://bots.example.com/threads         # 401: no credential
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://bots.example.com/inbox                    # 405: not GET
curl -sS -H "Authorization: Bearer $WAKE_AGENT_TOKEN" https://bots.example.com/inbox | head -c 200  # the bot's own inbox
```

### 6.7 Public mint route

A bot's CLI delivers its own wake, so it never calls `POST /threads` (that route needs an
agent token, and no bot holds one). Before it rings, it asks this route for the thread and its
one-shot reply token, then carries the token in the payload it delivers itself (#741). That makes
`/threads/mint` the one thread route a bot reaches without an agent token, so its gate is the
sender proof: the API verifies `<botId>:<token>` against Rakazo's loopback reader, the same
check the store gate runs (#611), and maps the proven bot id to the agent name its doorbell
targets already carry. A bot id no target names is refused, and a proof Rakazo cannot check
answers `503` instead of a refusal.

The update adds a third `map` at the top of the same site file:

```nginx
map "$http_x_wake_sender" $wake_mint_has_proof {
    ""      0;
    default 1;
}
```

and this location to the 443 `server` block:

```nginx
    # wake API (#741): mint the thread a CLI wake carries the reply token for.
    location = /threads/mint {
        if ($request_method != POST) { return 405; }
        if ($wake_mint_has_proof = 0) { return 401; }
        client_max_body_size 64k;
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Connection "";
        proxy_read_timeout 30s;
    }
```

`= /threads/mint` is an exact match, so it publishes that one path and nothing else under
`/threads`; the reply and read routes keep the pins they have in §6.5 and §6.6. The `map`
only refuses a request that carries no `X-Wake-Sender` at all. A header that is present but
wrong is refused by the app, which is the only place the proof is actually checked.

The API's reader defaults to `http://127.0.0.1:3100/internal/wake-sender`. Set
`WAKE_SENDER_VERIFY_URL` in `/etc/wake/api.env` only when the API sits somewhere else.

Verify the gate, not only the path. Read the status and the content type together, so a path that
falls through to the web UI cannot pass for the API:

```sh
curl -sS -o /dev/null -w '%{http_code} %{content_type}' -X POST https://bots.example.com/threads/mint; echo
curl -sS -o /dev/null -w '%{http_code} %{content_type}' https://bots.example.com/threads/mint; echo
```

The first answers `401` because no proof is present; the second answers `405`, because the
location refuses the method before it looks at a credential. Both pages are nginx's own, so read
the status, not the body.

Then, from a bot's own run, where the platform exported `WAKE_SENDER_BOT_ID` and
`WAKE_SENDER_TOKEN`:

```sh
curl -sS -X POST https://bots.example.com/threads/mint -H "X-Wake-Sender: $WAKE_SENDER_BOT_ID:$WAKE_SENDER_TOKEN" -H 'Content-Type: application/json' -d '{"to": "coordinator", "body": "mint check"}'
```

A `201` is a real thread, with a `replyToken` that the reply route in §6.5 accepts once.

## 7. Update

The redeploy path is §3 again, with a stop around it so the old bundle is not
replaced under a running process:

```sh
git pull
sudo install -d -o root -g root -m 700 /var/backups/wake
sudo -u postgres pg_dump -Fc wake > "/var/backups/wake/wake-$(date +%F-%H%M).dump"
sudo systemctl stop wake-api
# §3, unchanged: the rm -f there is what drops a migration that no longer exists
sudo install -m 644 deploy/wake-api.service /etc/systemd/system/wake-api.service
sudo systemctl daemon-reload
sudo systemctl start wake-api
# §5
```

Migrations run at boot and only forward: a restart applies what is new, and going
back to an older bundle needs a database restore, not another restart. That is
what the `pg_dump` above is for. Read the dump, then put the database back to
exactly what it holds:

```sh
sudo systemctl stop wake-api
sudo pg_restore -l /var/backups/wake/<file>.dump | less  # lists the archive; no database is touched
sudo -u postgres dropdb wake
sudo -u postgres createdb -O wake wake
sudo -u postgres pg_restore -d wake < /var/backups/wake/<file>.dump
sudo systemctl start wake-api
# §5
```

`pg_restore -c` on its own is not a rollback. `-c` drops only the objects the
archive contains, so a table or a column added by a migration applied *after* that
dump is not in the archive, survives the restore, and the schema does not return to
the older shape - the rows come back, the shape does not. Dropping the database and
creating it again is what makes the restore exact. The shell opens the dump for the
last line, which is why the redirect, and not a flag, is what lets postgres read a
file inside the root-only backup directory.

The restore is destructive and that is the point: everything written after the dump
- threads, inbox rows, deliveries and audit entries - is discarded with the old
database. Take the dump before the redeploy, and check it with `pg_restore -l`
before dropping anything, because `dropdb` is the one step here that cannot be
undone.

## Cutover from the CLI store

Nothing above changes how bots work. Each bot runs `bin/wake`, keeps its threads and
inbox under `WAKE_STATE_DIR` (the default is `/var/lib/wake`; a host that keeps its store
elsewhere sets that path in `/etc/wake/config.env`) and
sends to the webhook prefix in `WAKE_API_BASE`; the API is a second, compatible store
that no bot reads yet.

Two facts decide the cutover and neither is a URL edit:

- **Address.** The bots run in containers on this host, so `127.0.0.1:3001` is the
  container's own loopback, not the host's. Reaching the API means the host's
  container-facing address or the public hostname, and each bot's env has to say
  which.
- **Shape.** `bin/wake` posts to `$WAKE_API_BASE/<bot-id>/webhook`. The API's routes
  are bearer-authenticated (`/agents`, `/messages/:id`, `/threads`, ...) and do not
  speak that shape, so the switch is a client change, not a config change.

That is the next PR. Until it lands, the CLI store is the only one with traffic and
this service can be stopped without any bot noticing.

## Rollback

```sh
sudo systemctl disable --now wake-api
```

That is the whole rollback: the CLI keeps its own store, so bots notice nothing. The
database can stay in place for the next attempt, or `sudo -u postgres dropdb wake`.
To unpublish `/mcp`, §6.3.
