# Shipping the store-proven sender (#611)

Status: nothing installed, nothing deployed, no restart. This is the plan the artifacts ship with.

The change moves the silent-sender check from the caller's environment to the store boundary: the
SSH gate in front of `/var/lib/rakazo-wake/threads` refuses a record that claims a bot unless the
append carries `v1 <botId>:<token>` on its first line and the API confirms that token belongs to
that bot. Two repositories ship it, and the API goes first because the gate has nothing to ask
until it exists.

## Artifacts and shas

| Artifact | sha256 | Installed as |
| --- | --- | --- |
| `deploy/gate/rakazo-wake-gate.v12` (27,679 B) | `692b06fd7f3bc05207cfeae488204f186b54dacce874b517840b725d416bba69` | `/usr/local/bin/rakazo-wake-gate` (root:root 0755; forced command in the wakeops key) |
| `bin/wake` | `0236bd571082be12fe96cbbc6d0fdc885c910b39fa7746fbf219ce70a310982c` | `/home/rakazo/.local/bin/wake` in the team container, and `/usr/local/bin/wake` on the host |
| `bin/wake_config.py` | `66e39f11e6c534c72d9995f603db2ba1935b827893e310b305f687aac6d02d32` | `/home/rakazo/.local/lib/wake/wake_config.py` |
| Hivemind API: `apps/api/dist/index.js` after build | recorded at deploy; the live pre-state is `b21b9c6421f669582a639af39e19ac6799dc3057b30f9a67c75457cb9db1a76e` (8,949,186 B) | `apps/api/dist/index.js` in the API checkout, service `rakazo-api` |

Installed right now, for the rollback: gate v11 `0a666bbcaa02946d1ff26c52d9202b73d307359b2454810029feee15c4c013ab`;
CLI `90910b0b35f37c10b8120296689dbfc0a03cb66e8ab70b51f3efcad14f8a7443` on both copies;
`wake_config.py` `c99146b55e4c1f8895fd0e14dea0c65cafe901d4c632727b8c36eb327357b10a`.

`/opt/wake/ops/wake-cli` (a4bd99d2..., Nov 17) is a third CLI copy. No unit references it; it is
not in this plan and should be diffed before anyone touches it.

## Order

Each step fails closed (a refused call, nothing written), and the order is chosen to keep bot
silent sends working across the swap.

1. **API.** Merge the Hivemind PR and let CD deploy it. Verify, on the host:
   `curl -sS -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:3100/internal/wake-sender -d '{}'`
   answers `400` (not 404: 404 means the route is not live yet).
2. **Gate.** Back up v11, copy v12 in, review it first with
   `bin/ops/wake-gate-check gate.v12 --selftest ... --harness ...` (the harness files stay on the
   host). The forced command execs the file per call, so no restart.
   From this moment an old CLI's bot silent send is refused (`wake-gate: refused: a record that claims
   bot:... needs a sender proof`); human and skill appends are untouched.
3. **CLI.** Copy `bin/wake` and `bin/wake_config.py` into the container home and to
   `/usr/local/bin/wake`. Both files matter: the route is in one, the blank-flag fix in the other.
4. **Config.** Write `WAKE_SENDER_REQUIRED=1` into the file layer so a blank environment cannot
   switch it off: `/etc/wake/config.env` on the host, `~/.config/wake/config.env` in the guest
   home (that is the file the guest CLI reads; `/etc/wake` does not exist in the container).

## Backup and rollback

- Gate: `cp /usr/local/bin/rakazo-wake-gate /root/rakazo-wake-rollback/rakazo-wake-gate.v11-$(date +%Y%m%d)`
  before the copy. Rollback is the reverse copy; no restart.
- CLI: copy `/home/rakazo/.local/bin/wake` to `.../wake.bak-611` and the same on the host before
  overwriting.
- Config: copy `config.env` to `config.env.bak-611` before editing.
- API: rollback is redeploying the recorded pre-state sha above (CD from the previous commit).

## Verification after each step

- Step 1: the curl above answers 400; `systemctl show -p MainPID --value rakazo-api` unchanged after the
  deploy settles; no 5xx in the API log for `/internal/wake-sender`.
- Step 2: from the container, a human silent send still queues
  (`wake engineer "probe" --silent`); a hand-built unproven bot append is refused
  (`ssh wakeops@the-gate-host "wake-proven-append /var/lib/rakazo-wake/threads/<id>.jsonl"` with a bot
  record on stdin answers `wake-gate: refused` and the file does not grow). Do not use the real
  store for this: run it against a scratch gate process, or accept the refusal as the only outcome.
- Step 3: `wake --silent` from a bot run lands, and `grep -c 'v1 ' /var/lib/rakazo-wake/threads/*`
  answers 0 everywhere (the proof never reaches the store).
- Step 4: in a bot run, `WAKE_SENDER_REQUIRED= wake engineer "probe" --silent` still lands (the file
  layer answers), and `WAKE_SENDER_REQUIRED=0` is refused by the gate.

## What needs Joshua

- Merging the two PRs (wake and Hivemind) - both are his call, and the Hivemind one deploys on merge.
- Whether gate artifacts belong in the repository at all (`deploy/gate/`); the design note says it is
  the maintainer's decision. If the answer is no, the directory goes and the artifact travels out of
  band as before.
- Installing the gate and the CLI, and writing `WAKE_SENDER_REQUIRED=1` into both file layers.

