# Gate review copies

`rakazo-wake-gate.vN` is the review copy of the SSH forced-command gate that fronts the wake
thread and inbox store on the operator host. Nothing installs from here and nothing imports it:
the installed copy is `/usr/local/bin/rakazo-wake-gate`, its sha256 is what CHANGELOG records as
the gate's identity, and `bin/ops/wake-gate-check` is what reviews an artifact before install
(hash, selftest, adversarial harness, e2e).

Why the file is here: a change the client depends on - a new route, a new refusal - has to be
reviewable in the same pull request that sends it. The design note in `tests/test_gate_pins.py`
still holds: where a gate lives is a property of one machine, never of the repository, and
installing one stays a host action. Whether committing gate artifacts at all is the right answer
is the maintainer's call; if it is no, this directory goes and the artifact travels out of band
as it did before v12.

## v12 (#611)

Adds `wake-proven-append <thread>.jsonl`: stdin is one `v1 <botId>:<token>` line, then the
records. The gate resolves the alias in each record's `from` through `/var/lib/rakazo-wake/bots.tsv`,
requires the proof to name that same bot, and asks the API's loopback sender reader
(`http://127.0.0.1:3100/internal/wake-sender`) whether the token is that bot's. The proof line is
consumed and never appended; no audit line carries it.

The plain append route now refuses any payload that claims a bot, in any line. A client that
predates v12 sends no proof, so its bot silent sends are refused until the client is updated:
that is the fail-closed half of the change, not a bug.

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

