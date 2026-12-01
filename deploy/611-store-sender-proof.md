# Shipping the store-proven sender (#611)

Status: executed on 2026-12-01. Gate v12, both CLI files and both config layers went in 13:34-13:35 PHT; the API carried #85 from 14:08. The step 1 checks and the end-to-end runs passed 14:11-14:13 (#611). The shas below are the ones installed and verified.

The change moves the silent-sender check from the caller's environment to the store boundary: the
SSH gate in front of `/var/lib/rakazo-wake/threads` refuses a record that claims a bot unless the
append carries `v1 <botId>:<token>` on its first line and the API confirms that token belongs to
that bot. Two repositories ship it, and the API goes first because the gate has nothing to ask
until it exists.

The CLI attaches that proof whenever the run holds a sender token and the label claims a bot.
`WAKE_SENDER_REQUIRED` does not switch the store check off; it only tells the API what to require.
**Runbook:** `WAKE_SENDER_REQUIRED=0` no longer disables the check. A bot's silent send is proven
whenever the run holds a token; without one it fails at the gate. Blanking the flag breaks that
send instead of switching the check off.
The gate normalizes bot claims (NFKC, strip, case-insensitive `bot:` prefix and alias) and reads the
`owner` field like `from`. Its call to the API bypasses any environment proxy and refuses every redirect.

## Artifacts and shas

| Artifact | sha256 | Installed as |
| --- | --- | --- |
| `deploy/gate/rakazo-wake-gate.v12` (29,098 B) | `d1854197772d97d5d356a34fffa76bb2a2ff24c7df7d5abf2776eeb279911fd4` | `/usr/local/bin/rakazo-wake-gate` (root:root 0755; forced command in the wakeops key) |
| `bin/wake` | `8accca727b33551d6204b2bd3ab1aeb7ba6f7882a7d5067163bd9a5e4343aba4` | four copies: `/usr/local/bin/wake` on the host; `/home/rakazo/.local/bin/wake` in the team container; `~/.local/bin/wake` in the X Scout (`xscout`) and Accounts & Shopper (`accounts`) bot homes |
| `bin/wake_config.py` | `66e39f11e6c534c72d9995f603db2ba1935b827893e310b305f687aac6d02d32` | five copies: `wake_config.py` beside each of the four `wake` copies (`/usr/local/bin/`, and `.local/bin/` in the team, X Scout and Accounts & Shopper homes), plus `/home/rakazo/.local/lib/wake/wake_config.py` in the team container |
| Hivemind API: `apps/api/dist/index.js` after build | as deployed 2026-12-01: `8bcd48df42c077b87a05d2dd4031c95db40cf29dc4693a21aec356503fe2177b` (8,950,865 B, built from `c24d3188`, the #85 merge); the live pre-state was `b21b9c6421f669582a639af39e19ac6799dc3057b30f9a67c75457cb9db1a76e` (8,949,186 B) | `apps/api/dist/index.js` in the API checkout, service `rakazo-api` |

A CLI imports `wake_config` from its own directory (`sys.path.insert(0, dirname(realpath(__file__)))`),
so each `wake` copy needs its sibling `wake_config.py`. The lib copy is not what the team `wake-mcp`
imports (that is the sibling in `.local/bin`); it is kept in step with the others anyway.

Where the home directories are on this host: the team container's `/home/rakazo` is
`~/hivemind/data/homes/team-420ad12e8ccc0d8d6d2a6de6aff2bd7c`; X Scout is
`homes/cmwekjs4pbicfn9q30nn52jbt`; Accounts & Shopper is `homes/cmwfvmhplw1qn9ak8pk9j1jbt`.

Installed right now, for the rollback: gate v11 `0a666bbcaa02946d1ff26c52d9202b73d307359b2454810029feee15c4c013ab`;
CLI `90910b0b35f37c10b8120296689dbfc0a03cb66e8ab70b51f3efcad14f8a7443` on all four `wake` copies;
sibling `wake_config.py` `ec214dc1...` on all four;
`lib/wake/wake_config.py` `c99146b55e4c1f8895fd0e14dea0c65cafe901d4c632727b8c36eb327357b10a` in the team container.

`/opt/wake/ops/wake-cli` (a4bd99d2..., 36,278 B, Nov 17) and its sibling `/opt/wake/ops/wake_config.py`
are a further CLI copy outside this plan. No unit references it; see "Out of scope" below.

## Order

Each step fails closed (a refused call, nothing written). The order is chosen so that no new CLI ever
runs in front of an old gate: a CLI that holds a token now always attaches a proof, and gate v11 refuses it.
So the gate goes first, and every CLI copy comes after it.

Bot silent sends are refused from step 2 until step 3 is on every copy. That window is the cost of the
swap; keep it short.

1. **API.** Merge the Hivemind PR (Anxiety471/Hivemind#84) and let CD deploy it. Verify, on the host,
   three answers from the loopback reader - a mounted route is not a working one:
   - `-d '{}'` answers `400`: the route is live (404 means it is not deployed yet) and rejects an empty body.
   - a real bot id plus that bot's sender token answers `200`: the reader resolves a secret and says the
     token is the bot's. Read the pair from the host (registry `/var/lib/rakazo-wake/bots.tsv`, secret
     `sender:<botId>`); never paste either into a ticket or a shell history.
   - the same id with one character of the token changed answers `401`: it still refuses a wrong token.

   Why all three: on 2026-12-01 Hivemind#84 shipped a reader that read `bots`/`secrets` through the
   unscoped Prisma client while those tables are RLS-gated (#85). It answered `400` to `{}` and `401` to
   every real sender, so a step 1 that only asked for the `400` went green on a route that could never
   verify anyone. The `200` for a real bot is the only proof the reader works; the `401` is the proof it
   still refuses a bad token.

   This merge deploys the route before the gate exists. That window is intentional and harmless: the route is additive,
   loopback-only, and nothing calls it until the gate is installed. Through the public proxy the path falls
   to `location /` (the web app, port 5173), so a `POST https://<public-host>/internal/wake-sender`
   answers `404`; a `GET` answers `200` from the web app, so use `POST` for the check.
2. **Gate.** Back up v11, copy v12 in, review it first with
   `bin/ops/wake-gate-check gate.v12 --selftest ... --harness ...` (the harness files stay on the
   host). The forced command execs the file per call, so no restart.
   From this moment an old CLI's bot silent send is refused (`wake-gate: refused: a record that claims
   bot:... needs a sender proof`); human and skill appends are untouched.
   **New dependency:** from this step a bot's silent send needs rakazo-api's loopback reader
   (`http://127.0.0.1:3100/internal/wake-sender`) to verify the token. If the API is down, the send
   fails closed: refused, nothing written.
3. **CLI.** Copy `bin/wake` and its sibling `bin/wake_config.py` into all four places (the host
   `/usr/local/bin/`, and `.local/bin/` in the team container, X Scout and Accounts & Shopper), then the
   lib copy `/home/rakazo/.local/lib/wake/wake_config.py`. Both files matter in each place: `bin/wake` carries
   the proof route, and `bin/wake_config.py` makes a blank `WAKE_SENDER_REQUIRED` read the file layer. Do not start this step before step 2 is done on the host.
4. **Config.** Write `WAKE_SENDER_REQUIRED=1` into the file layer so a blank environment cannot
   switch it off: `/etc/wake/config.env` on the host, `~/.config/wake/config.env` in the team container
   home (that is the file the guest CLI reads; `/etc/wake` does not exist in the container).

## Pre-install checks

Read-only; run them before step 1 and again before step 3. Expected output is in the comment.

```sh
# Registry: 14 aliases, same ids as the operator's copy (diff prints nothing)
cut -f1 /var/lib/rakazo-wake/bots.tsv | wc -l                       # 14
diff <(cut -f1,2 /var/lib/rakazo-wake/bots.tsv) <(cut -f1,2 ~/.config/wake/bots.tsv) && echo same   # same

# Installed copies (compare with the Artifacts section; names only, no values)
sha256sum /usr/local/bin/wake /usr/local/bin/wake_config.py          # 90910b..., ec214dc...
sha256sum ~/hivemind/data/homes/*/.local/bin/wake ~/hivemind/data/homes/*/.local/bin/wake_config.py | grep -v '\.bak'
                                                                     # the same 90910b... and ec214dc... pairs
sha256sum ~/hivemind/data/homes/team-420ad12e8ccc0d8d6d2a6de6aff2bd7c/.local/lib/wake/wake_config.py   # c99146...
sha256sum /usr/local/bin/rakazo-wake-gate                            # 0a666b... (v11)

# Config: no WAKE_SENDER_REQUIRED line yet (0 before step 4)
grep -c '^WAKE_SENDER_REQUIRED' /etc/wake/config.env ~/hivemind/data/homes/team-420ad12e8ccc0d8d6d2a6de6aff2bd7c/.config/wake/config.env

# Sender rows: one per bot, and the set equals the registry ids. Counts and ids only, no tokens.
# Needs a role that can read `secrets` (rakazo-api's Secret table, kind "sender:<botId>"); the agy_ro
# role is denied that table by design.
SENDERS="select substr(kind,8) from secrets where kind like 'sender:%' order by 1"
psql -h 127.0.0.1 -U <role> -d rakazo -At -c "$SENDERS" | wc -l               # 14
diff <(psql -h 127.0.0.1 -U <role> -d rakazo -At -c "$SENDERS") <(cut -f2 /var/lib/rakazo-wake/bots.tsv | sort)   # no output
```

Observed on this host (read-only, before this doc was written):

- Registry: 14 lines in `/var/lib/rakazo-wake/bots.tsv` and in `~/.config/wake/bots.tsv`; the id columns are identical.
- Hashes: CLI `90910b...` on the host and in all three bot homes; sibling `wake_config.py` `ec214dc...` on the host and in all three; lib copy `c99146...`; gate v11 `0a666b...`.
- `WAKE_SENDER_REQUIRED` lines: 0 in `/etc/wake/config.env` and in the team container's `config.env`.
- API: `rakazo-api` active; `apps/api/dist/index.js` is `b21b9c64...`, 8,949,186 B, with 0 matches for `internal/wake-sender` (route not live). Loopback `GET` on 3100 answers 404.
- Sender rows: not counted. `agy_ro` cannot read `secrets`, so the 14-row check is still to run from an allowed role.

## Backup and rollback

- Gate: `cp /usr/local/bin/rakazo-wake-gate /root/rakazo-wake-rollback/rakazo-wake-gate.v11-$(date +%Y%m%d)`
  before the copy. Rollback is the reverse copy; no restart.
- CLI and sibling config: before overwriting, copy each `wake` to `wake.bak-611` and each `wake_config.py`
  to `wake_config.py.bak-611`, in all four places. The lib copy gets `wake_config.py.bak-611` too.
- Config: copy `config.env` to `config.env.bak-611` before editing (host and team container).
- API: rollback is redeploying the recorded pre-state sha above (CD from the previous commit).

Roll back in reverse order: the config files first, then the CLI copies (all four `wake` files with their
siblings, and the lib copy), then the gate. Between the first restore and the last, bot silent sends are
refused either way, so do the three together.

## Verification after each step

- Step 1: three answers from the loopback reader, not one - `-d '{}'` answers `400` (mounted, empty
  body refused); a real bot id plus that bot's sender token answers `200` (`{"ok":true,"botId":...}`,
  the only proof the reader resolves a secret); the same id with one character of the token changed
  answers `401`. Then the proxy `POST` answers 404, `systemctl show -p MainPID --value rakazo-api` is
  unchanged after the deploy settles, and no 5xx in the API log for `/internal/wake-sender`. A 400
  alone is not a pass: on 2026-12-01 the #84 route answered 400 while it 401'd every real sender (#85).
- Step 2: from the container, a human silent send still queues
  (`wake engineer "probe" --silent`); a hand-built unproven bot append is refused
  (`ssh wakeops@the-gate-host "wake-proven-append /var/lib/rakazo-wake/threads/<id>.jsonl"` with a bot
  record on stdin answers `wake-gate: refused` and the file does not grow). Do not use the real
  store for this: run it against a scratch gate process, or accept the refusal as the only outcome.
- Step 3: `wake --silent` from a bot run lands, and no store line has the proof shape
  (`v1 <botId>:<token>`: a 20+ character id, then `:`, then a token) - expect 0. Do not grep `v1 `
  alone: ordinary prose ("wake v1 ...") answers non-zero and looks like a leak.
- Step 4: in a bot run, `WAKE_SENDER_REQUIRED= wake engineer "probe" --silent` still lands (the file
  layer answers). A bot run with no token, `env -u WAKE_SENDER_TOKEN WAKE_SENDER_REQUIRED=0 wake engineer "probe" --silent`,
  is refused by the gate. If it lands instead, that is a finding, not a pass: stop and roll back.

## Out of scope

`/opt/wake/ops/wake-cli` (a4bd99d2..., 36,278 B, Nov 17) and `/opt/wake/ops/wake_config.py` (94ab84...) are
not part of this plan. No systemd unit references them (`sudo -n grep -rIl -e wake-cli -e ops/wake /etc/systemd /lib/systemd /usr/lib/systemd`
prints nothing; without sudo one unit file, `llm-router.service`, is unreadable). They should be diffed
before anyone touches them.

Accepted limit: the host CLI, and any process on the host in group `wake`, writes the store without the
gate, so it sits inside the trust boundary; the gate bounds the guest containers, not the host.

Follow-up, its own card: the inbox append route (`inbox append` in the gate, `inbox_push` in `bin/wake`)
also takes a `from` field that can claim a bot. It is out of scope for #611 and no test or route here
changes it.

## Decisions

- **Merge and install (answered 2026-12-01 12:33 PHT):** "Merge on Engineer's SHIP, then install now
  with backups and rollback." Both merges are Engineer Bot's under the standing grant once CI is green
  and its SHIP is pinned to the head; the Hivemind one deploys on merge (step 1), and the install runs
  immediately after in the order above.
- **Gate-in-repo policy (answered 2026-12-01 13:41 PHT):** keep `deploy/gate/` committed and amend
  the note. The repository copy is the source of truth for the artifact; installing one stays a
  per-machine host action (wake#287).
