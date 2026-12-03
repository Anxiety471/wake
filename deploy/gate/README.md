# Gate review copies

`rakazo-wake-gate.vN` is the review copy of the SSH forced-command gate that fronts the wake
thread and inbox store on the operator host. Nothing installs from here automatically and nothing
imports it: the installed copy is `/usr/local/bin/rakazo-wake-gate`, its sha256 is what CHANGELOG
records as the gate's identity, and `bin/ops/wake-gate-check` is what reviews an artifact before
install (hash, selftest, adversarial harness, e2e).

Why the file is here: a change the client depends on - a new route, a new refusal - has to be
reviewable in the same pull request that sends it. The design note in `tests/test_gate_pins.py`
holds in the part that matters: where a gate is installed is a property of one machine, never of
the repository, and installing one stays a host action. The artifact itself lives here as the
source of truth, and the review copy is the same bytes that are installed. The maintainer's call
(2026-12-01) is to keep it committed and amend the note, not move it out of band.

## v12 (#611)

Adds `wake-proven-append <thread>.jsonl`: stdin is one `v1 <botId>:<token>` line, then the
records. A bot label is read one way everywhere in the gate: NFKC-normalized first (so a fullwidth colon or
letter is the same label as its ASCII form), then stripped, then the `bot:` prefix compared
case-insensitively, and the alias lowercased to meet `/var/lib/rakazo-wake/bots.tsv`. A record
names a bot when its `from` or its `owner` does; both fields go through the same rule. The gate
resolves each claimed alias through `bots.tsv`, requires the proof to name that same bot, and asks
the API's loopback sender reader (`http://127.0.0.1:3100/internal/wake-sender`) whether the token is
that bot's. So `Bot:coordinator`, ` bot:coordinator`, `BOT:crumb`, `bOt:engineer`, a fullwidth
`bot\uff1agrok`, and fullwidth `\uff42\uff4f\uff54:crumb` are all bot claims: unproven they are
refused, and a proof for one bot never stands for another. The proof line is consumed and never
appended; no audit line carries it.

The verification call goes through an opener that ignores the environment's proxy variables and
refuses every 3xx: a proxy would answer for the API and vouch for any token, and a followed redirect
would re-send the token to wherever it names. A redirect from the reader is a refusal.

A reader that never answers is not a refusal of the token. A refused connection, a timeout, a 5xx or
a body that is not an answer raises `VerifierSilent`, and the gate answers "the sender check did
not run: the loopback verifier did not answer (...); the token was not judged and nothing was
written". `bin/wake` passes that sentence through with no token advice, because the token was
never judged; a 4xx, and a 3xx the opener refuses to follow, stay the reader's refusal of the proof
(#703 follow-up). An append whose host command exits non-zero with no bytes names its exit status
instead of stopping at the colon.

The plain append route now refuses any payload that claims a bot in `from` or `owner`, in any line.
A client that predates v12 sends no proof, so its bot silent sends are refused until the client is
updated: that is the fail-closed half of the change, not a bug. The CLI attaches the proof whenever
its run holds one, so a client with the flag unset or `0` and a valid token still lands through the
proven route; only a run with no token is refused by the gate.

## Install order

API first, then gate, then client:

1. The API ships `/internal/wake-sender` (loopback, 127.0.0.1:3100). Without it the gate cannot
   verify anything and refuses every bot claim.
2. The gate is installed (v11 backed up first). From here old clients' bot silent sends are
   refused and human/skill appends are untouched.
3. The client is installed: `bin/wake` and `bin/wake_config.py` both, because the route and the
   blank-flag fix live in different files.
4. `WAKE_SENDER_REQUIRED=1` is written to the file layer (`/etc/wake/config.env` on the host,
   `~/.config/wake/config.env` in a guest home) so a blank environment cannot switch it off.

Rollback: restore the v11 file (per-call exec, no restart), then the previous `bin/wake`.

