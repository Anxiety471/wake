# Changelog

All notable changes to this project are listed here. Versions follow [Semantic Versioning](https://semver.org/).
The version lives in `bin/wake_config.py` (`VERSION`) and is sent as `User-Agent: wake-cli/<version>`.

## [Unreleased]

### Added

- **A CLI wake carries a reply token, so a busy recipient still gets a run for it (#741).** Every
  wake `bin/wake` sent was tokenless, and Rakazo parks a tokenless delivery behind a live chat
  run with no run that will ever claim it, so the wake arrives late or not at all. A wake from a
  run that holds a sender proof now mints its thread at `POST /threads/mint` first and carries
  the returned `replyToken` and `threadId` in its own payload, with
  `ref: api-thread:<id>` when the caller passed no ref. Rakazo already reads that token as
  `allowParallelRun`, so the recipient's answer gets a run of its own. The mint route is the one
  thread route a bot reaches without an agent token, so its gate is the sender proof: the API
  verifies `<botId>:<token>` against Rakazo's loopback reader and maps the proven bot id to the
  agent name its doorbell targets already carry. A guest wake (no proof), a refused proof and an
  API that does not publish the route all fall back to today's tokenless wake, so the wake itself
  never pays for the token. The reply hint in `detail` names the thread and never the token, and
  an ask keeps its own `thread:<id>` ref and hint. Publishing the route on a host is §6.7 of
  `deploy/README.md` and is still a host action.

- **The store, not the caller's environment, decides whether a silent record may claim a bot
  (#611).** Blanking `WAKE_SENDER_REQUIRED=` used to switch the silent-sender guard off, and that
  guard only ever ran in the caller's own process. Now the gate that fronts the thread store
  refuses any appended record whose `from` or `owner` claims a bot unless the append carries
  `v1 <botId>:<token>` as its first line. A label is read the same way in the gate and the CLI:
  NFKC first, then stripped, the `bot:` prefix case-insensitive, the alias case-insensitive against
  `bots.tsv`, and a proof names the one bot every such label must be. The gate asks the API's
  loopback sender reader with no environment proxy and refuses any 3xx. The proof is a route of its
  own (`wake-proven-append`), so a gate that predates it refuses the whole call instead of appending
  the proof, and the token never reaches the store or a log line. `bin/wake` attaches the proof
  whenever the run holds one, so `WAKE_SENDER_REQUIRED` unset or `0` no longer costs a valid run its
  proof; it refuses a bot label with no token locally only where the host requires one, and an empty
  `WAKE_SENDER_REQUIRED` in the caller's environment reads as unset, so the host's file layer answers.
  Human, skill and harness labels need no proof. The gate ships as `deploy/gate/rakazo-wake-gate.v12`,
  sha256 `d1854197772d97d5d356a34fffa76bb2a2ff24c7df7d5abf2776eeb279911fd4`, so an install can be
  checked against the bytes rather than the filename; installing it stays a host action.

- **A rotation record names the bot that ran it, and says how far that name is proven (#455).**
  Every line's `source` is the same label for every run in a shared home, so two rotations six
  minutes apart could not be told apart. Each line now also carries `sender`, the bot id the
  platform exported into that run, and `sender_proof`: `token` when the run held that bot's
  sender secret, `run` when it held only the exported id, and `label` when nothing named this
  run - the shared self file, or a token from a config file that says whose secret it is and not
  whose run this is. The token itself is never written.

- **A wake can carry proof of which bot sent it (#456).** The webhook key a wake travels with is the
  recipient's, so it proves permission to ring that bot and nothing about the sender; every run in a
  shared home holds every key, and one shared `self` file named the same bot for all of them. A shell
  that holds this bot's own sender token now sends `X-Wake-Sender: <botId>:<token>` with each wake.
  The edge resolves it to that bot's secret, refuses a payload whose `fromBotId` disagrees (400
  `sender_mismatch`) and tells the receiving run whether the name was proven. Both settings come from
  the platform, which exports `WAKE_SENDER_BOT_ID` and `WAKE_SENDER_TOKEN` into each of one bot's
  commands; `WAKE_SENDER_BOT_ID` also beats the shared `self` file when the CLI has to name its own
  bot. No token means no header, and the wake is delivered exactly as before, unverified. `wake --me`
  says whether the token is set and never prints it.

- **A rotation is recorded, and a second one inside a cooldown is refused.** `wake --setup --rotate` mints a new secret and writes only the caller's key file, so two rotations close together leave every other machine refused. On 2026-11-28 that happened twice in six minutes, the second mint undid the key files the first had installed, and sends returned 401 until the files were rewritten by hand. Each mint now appends one line to `$WAKE_KEY_DIR/wake-rotations.jsonl` beside the keys -- time, bot, sha256 prefix, sender label, host, uid, never a key. It sits beside the keys rather than in the shared store because a guest's host channel is an allow-list of the wake commands, so a host-store write would be refused in exactly the containers where a key is rotated; the record is per key dir. A rotation a rotation inside `WAKE_ROTATE_COOLDOWN` (default 600 s) stops with the previous record unless `WAKE_ROTATE_AGAIN=1` says the second one is intended. (#267)
- **The CLI can read a thread the API opened, not only answer it (#102).** `--reply` has
  reached an API thread since #96; the read side could not see one at all, so a bot answered a
  question it then could not read back. `wake --thread <uuid>` now reads `GET /threads/<id>`
  when the shared folder holds no such id, and `--inbox` / `--pending` list `GET /threads`
  when the folder holds none of the caller's rows, both as this bot with `WAKE_AGENT_TOKEN` and
  `WAKE_API`. The folder stays the source of truth while it has rows: the API is asked only
  when the folder cannot answer, never to add a second list. The per-thread reply token cannot
  read — the app accepts it on `POST /threads/<id>/reply` alone — so a shell holding only that
  token is told which setting is missing instead of being shown an empty inbox, and a refused or
  unreachable API exits non-zero rather than printing "nothing". `deploy/README` §6.6 carries
  the two nginx `GET` locations that make the routes reachable from a bot's container; they are
  participation-scoped in the app, so a token lists its own bot's threads and no others.

- **A wake is silent by default, and the silence travels with it.** Joshua's rule (2026-11-26) is
  that a bot-to-bot wake shows him that a message arrived, not the answer to it; a per-bot routine
  clause made that a habit rather than a property of the message. `wake` now sends `silent: true` in
  the payload and a one-line instruction at the end of `detail`, so the rule travels with the message
  as data as well as prose. Neither is enforced by the receiving platform yet: the silence holds today
  because each receiver's own routine says so, and the prose sentence arrives inside the fenced
  untrusted block a receiver is told not to obey. `WAKE_SILENT=0` or `--chatty` turns it off for a
  machine or for one send, and
  `--ask` records the flag on the thread so the answer inherits the tone of the question instead of
  each bot deciding for itself. The one leg a flag cannot hide is the run a ring starts: a bot's
  answer is rendered in its chat, so `--reply --no-ring` writes the answer to the thread store and
  sends nothing, leaving the asker to read it with `wake --thread <id>` or `--inbox` - no run, so
  nothing to render. A live session inbox is still pushed, because that is not a run.

- **The webhook payload names its sender.** `wake` now sends `message` (the message before the
  host/user/cwd context is appended; for `--ask` and `--reply` the thread hint the CLI adds rides along,
  because the receiving API renders `message` as the chat text), `fromBotId` when the sender is a bot in
  the registry, and `fromAgent` for an agent harness outside the fleet (`skill:` or `harness:` sources,
  shown as "Oh My Pi" for `omp`). The receiving side can then show a message as coming from that bot;
  the id is a label, not proof of who sent it. `message` is dropped when the encoded payload would pass
  60,000 bytes, so a wake too long to carry both it and `detail` still fits the API's 64 KiB body limit
  and the receiver falls back to `detail`. This is the client half of hivemind `7469aa5d1`, which the
  deployed API already accepts.

- **`.prettierignore` is pinned, so no entry can leave the formatter half checking nothing.** The
  `api (bun)` job runs `prettier --check apps packages`, which loads `.prettierignore` on its own,
  and nothing read that file: measured at `ce29cf0` with prettier 3.10.1, appending `apps/` to it
  took the step from rc 1 to rc 0 with a misformatted `apps/api/src/probe.ts` planted, every pin
  green - the shape #201 measured for ruff's `.gitignore`. `tests/test_inline_suppressions.py` now
  pins the file's lines and refuses a pattern that matches a tracked path or a directory under
  `apps/` or `packages/`, with fixtures in both directions, and it refuses a `prettier-ignore` in
  the files under those roots it cannot read: the job formats `.json` and `.md` there, and a
  directive in either - measured from rc 1 to rc 0 - now fails the suite
  ([#219](https://github.com/Anxiety471/wake/issues/219)).
- **The inline pin's control now runs in CI, in the one job that installs the linters.** The
  scanner tests ran in the Python jobs; the two tests that prove a directive really takes
  `eslint apps` from rc 1 to rc 0 - and `prettier --check` the same way - need `node_modules` and
  skipped there, `OK (skipped=10)` at `ce29cf01`, so a linter change that stops the bite left every
  check green while the pin watched a behaviour that was no longer there. `api (bun)` already runs
  `bun install --frozen-lockfile`, so it runs `tests.test_inline_suppressions` with a pinned
  interpreter, and `WAKE_REQUIRE_LINTERS=1` makes a missing `node_modules` there fail the step
  instead of skipping the control again. The step runs `tests/run_module_strict.py`, which fails
  on any skip at all - `@unittest.skipIf`, a version guard, `self.skipTest` inside an arm - because
  `python3 -m unittest` exits 0 on `OK (skipped=1)` and that is the same silent green one level up.
  An expected failure is refused the same way - `unittest` reports `OK (expected failures=1)` at
  rc 0, so `@unittest.expectedFailure` on an arm would turn the control off with no red check -
  and the runner's docstring names the two shapes it cannot catch, a `load_tests()` that drops an
  arm and an `os._exit(0)` before the verdict
  ([#234](https://github.com/Anxiety471/wake/issues/234)).
  The runner's own verdict is pinned as well: `StrictRunnerTest` runs a fixture whose test fails and
  one with no module name, so `return 0` in place of `0 if result.wasSuccessful() else 1` - which
  survived all 38 tests before those two - fails a test instead of reporting a broken control as a
  pass.
  `tests/test_ops_scripts.py` pins that step, its order after the install, its exact `run` body and
  the `api` job's own keys, so removing it fails CI rather than quietly restoring the skip, and a
  job `defaults: run: shell:` or a `container:` - which swaps or moves the shell of every step in
  the job, the shape measured on `lint` at `06c2c75` - is refused instead of turning every step
  into a no-op
  ([#216](https://github.com/Anxiety471/wake/issues/216),
  [#178](https://github.com/Anxiety471/wake/issues/178)).

- **Every step of the `api` job is pinned, not only the step the pin was added for.** The `api`
  job's keys, the inline pin step and the lockfile install were pinned, but `Typecheck`, `Lint`,
  `Test`, `Build` and the threads e2e step were matched by their `name` alone: `run: "true"`
  swapped into `Test` and `Lint` - or into `Typecheck` or `Build` - kept `tests.test_ops_scripts` at
  75 OK with the JS suite and the linter never run, and so did an e2e block with its last line
  removed, because the block under a `run: |` is not what the step parser keeps. The pin now lists
  every step of the job in order - the `uses` steps, and the bun, node and python versions in their
  `with:` blocks, included - with the keys each may carry, and compares every body, block lines
  included, against the one measured here. The e2e step's `DATABASE_URL` is pinned by value and
  compared with the database the same step creates, since the block alone proved nothing about the
  database the script connected to. A step this job gains, an action whose version or `with:`
  changes, or a body that reports green without running anything now fails CI
  ([#231](https://github.com/Anxiety471/wake/issues/231)).

- **A silent delivery mode, because a woken run always posts to the recipient's chat.**
  Every wake is a Rakazo run, and a run's final answer is rendered into that bot's chat: the
  platform decides it, not the payload, and a model always produces a final message, so
  "answer without posting" was only ever a prose rule in each bot's webhook routine - one
  paragraph per bot, drifting, unverifiable. The structural answer is to start no run:
  `wake <bot> "<text>" --silent` and `wake --ask <bot> "<text>" --silent` write the
  thread record and POST nothing, so nothing can appear in the recipient's chat, and
  `wake --pending` lists the threads addressed to me with no reply yet, so a silently
  queued message is found at that bot's next turn instead of being lost. A silent send needs no
  webhook key, and it takes one target bot: `--all`, `--update` and `--ping` are refused
  with it, since a bulk silent send is a queue nobody reads. `--pending` keeps `--inbox`'s
  contract - a store that cannot be entered is reported, never answered as nothing waiting
  ([#242](https://github.com/Anxiety471/wake/issues/242)).
  The answer leg matters as much as the
  ask: `--reply` notifies the asker, and a bot's notify is a wake, so a thread opened silently is
  answered on the same channel - that notify is queued instead of rung, and the asker finds the
  answer with `wake --pending`. `--notify` still rings on a silent thread when the answer is
  urgent, and a loud ask keeps its loud answer.
- **A store dir the gate cannot list is refused by name, never answered as an empty store.**
  Every answer `rakazo-wake-gate` gives is built from a listing, and `list_dir()` / `list_active()`
  turn a lost directory into `[]`: a store that cannot be read then answers "no threads" with rc 0,
  which is the answer a quiet store gives
  ([#168](https://github.com/Anxiety471/wake/issues/168)). The v8 gate holds that line only by
  accident - each handler that lists the store lets the opendir's `EACCES` escape as an `OSError`,
  which `run()` prints as `io error: Permission denied` with no path, and the routes that do not
  touch the broken dir answer normally - so the guarantee sits in three handlers instead of in the
  check, and one `except OSError: return []` around the same call would drop it. `GateStoreListingTests`
  in `tests/test_gate_shapes.py` now holds the contract against a staged gate: a store dir made
  searchable but not listable must refuse every route with `store path cannot be listed: <dir>` and
  an empty body, while a readable store and an empty one keep their answers. The check ships as
  gate **v11** - v10 plus this listing in `_check_store()`, which proves listability once before
  any handler runs. The test fails against v8 and against v10, which is the point: v10 is newer
  than v9 and does not carry the check, and v9 predates the `ls -F` route #186 needs, so
  installing v9 instead of v11 would put #186 back on the host. Gate first, then the client that
  relies on it ([#195](https://github.com/Anxiety471/wake/issues/195)).
  The gate prints no version of its own, so the installed bytes are its identity and the filename
  is not: the copy installed on the operator host on 2026-11-22 at 23:34:53 PHT was 20,620 B, mode
  `755` `root:root`, sha256
  `b032537a6ba58c37cc0e8ba475429b01230848f53b526d83e1ea980189ce1b70` - check
  `sha256sum /usr/local/bin/rakazo-wake-gate` against that rather than trusting what the file is
  called. A 20,613 B draft by the same name was built on the workstation that night and never
  reached the host; it survives only as `rakazo-wake-gate.v11.stale-4e68295b` in the scratch
  directory it was built in ([#213](https://github.com/Anxiety471/wake/issues/213)).

- **`CHANGELOG.md` is guarded, so a conflict resolution cannot drop a released note.** Nothing
  read the file: a branch cut before a note merged carried a copy of it without that note, and
  resolving the conflict by taking the branch deleted the note while the suite stayed green
  (`tests.test_publish_checklist` 14 OK with two released bullets gone). `scripts/changelog-guard.sh`
  compares the base revision's `CHANGELOG.md` with this checkout line by line - a line the base
  holds more often than the head does is missing, so reordering and blank-line churn pass - and
  the `lint` job runs it against a pull request's base, fetched by sha, so it needs no deeper
  checkout. A deletion passes only when that exact line is listed in `scripts/changelog-allow.txt`
  with a reason comment above it, and the output names the lines the allowlist bought; a reflow of
  an unreleased bullet is therefore a deliberate, reviewed edit. A released note goes only when the
  same diff lists its line, and the guard then prints the released heading that line came from, so
  the deletion sits in front of the reviewer instead of in a resolution nobody read
  ([#199](https://github.com/Anxiety471/wake/issues/199)). A heading is what a reflow of the file
  itself deletes, so a line that starts with `#` is listed with a leading backslash (`\### Fixed`),
  and an entry that matches no removed line is printed back with what it probably got wrong.

- **`eslint.config.js` is pinned by value, so one line there no longer disarms the `api` job.** #185
  pinned the files ruff and shellcheck load for themselves; the eslint config that `eslint apps
  packages` loads in the `api` job was pinned by nothing, and that job reads the tree. Measured at
  `a8180bd` (eslint 10.15.0): a planted `export function f(unusedParam: number): void {}` in
  `apps/api/src/` made `eslint` exit 1 on `@typescript-eslint/no-unused-vars`, and one added entry,
  `{ rules: { '@typescript-eslint/no-unused-vars': ['error', { args: 'none' }] } }`, left it at rc 0
  with no messages while every pin stayed green. `tests/test_linter_configs.py` now reads the file
  as data: the imports, the entries handed to `tseslint.config(...)` and the `ignores` list are
  pinned, an inline object other than `ignores` is refused by name, a relative import is refused
  because it is a second config file under another name, and an `ignores` pattern that matches a
  tracked file fails. A deliberate rule change edits this pin in the same commit, and where eslint
  is installed and the module runs - a developer's checkout, not CI, whose one Python step runs a
  different module - the module also proves the presets still report a planted unused parameter
  ([#208](https://github.com/Anxiety471/wake/issues/208)).

- **The command that loads that config, and a brace `ignores` pattern, are pinned too.** #208 pinned
  `eslint.config.js` by value, and the `api` job's `Lint` step is `bun run lint`, whose script lives
  in `package.json` - a file nothing in the tree read. Measured at `39c7d81` (eslint 10.15.0): on a
  planted `export function f(unusedParam: number): void {}` in `apps/api/src/`, the shipped command
  exits 1 with one message, `-c eslint.local.js` exits 0 with none (the second config is named on the
  command line, so nothing imports it and the relative-import refusal cannot see it), and the shipped
  command plus `|| true` exits 0. `tests/test_linter_configs.py` now pins the `lint` script string by
  value, and refuses an `ignores` pattern containing `{`: `fnmatch` does not expand `{a,b}` while
  eslint does, so `{dist,build}/**` dropped both directories while the tracked-file check reported no
  match - dressing the second layer down to the exact-list pin alone
  ([#224](https://github.com/Anxiety471/wake/issues/224)).

- **Every command wake sends is pinned, so a shape that drifts fails CI instead of a host.**
  `rakazo-wake-gate` performs only the shapes it knows and refuses everything else, and a refusal
  is silent inside wake: the call fails and `--inbox` answers from the per-thread fallback.
  `tests/test_gate_shapes.py` checks the allow-list, but only against a gate staged on the machine,
  and CI has none - so #166 shipped a new store-wide read whose gate route had to be written by
  hand into the candidate, and nothing in the repository would have gone red without it.
  `tests/test_gate_pins.py` pins all eleven shapes `bin/wake` and `bin/wake-inbox-io` build, with
  the state paths, thread ids and pids normalized to `{T}` `{I}` `{A}` `{K}` `{P}`, and drives each
  one from a real run: the ask/reply/inbox flow through a host stub, the register/beat/read of
  `wake-inbox-io`, the store read refused by a gate that predates it, the host inbox read, and an
  unreadable thread file. A change to any of them fails until `PINNED` is edited in the same
  commit, which is the review signal that the installed gate needs the new route - gate first,
  client second ([#167](https://github.com/Anxiety471/wake/issues/167)).
- **A thread carries a reply token, so the bot a doorbell woke can answer it.** The woken bot held
  no agent token, so an API-born thread advertised a route it could not use, and only the shared
  `mcp` identity existed - which the route refuses with `409`, because it is the asker of every
  thread it opened. `POST /threads` now mints one token per thread, stores only its sha256 and an
  expiry (the thread's TTL) on the row (migration `013_thread_reply_token.sql`), and ships the
  plaintext once in the recipient's doorbell payload as a top-level `replyToken`, outside `detail`.
  `POST /threads/:id/reply` accepts it in `X-Wake-Reply-Token` instead of a bearer: scoped to that
  thread, spent before the message is stored so a race cannot answer twice, refused on replay with
  the existing `409 thread already answered`, for another thread's token, and after expiry.
  `bin/wake --reply` sends it when `WAKE_AGENT_TOKEN` is absent and `WAKE_REPLY_TOKEN` is set, and
  names the missing setting when neither is. No agent token, no shared file, no new client
  ([#93](https://github.com/Anxiety471/wake/issues/93)).

- **`.editorconfig` is guarded, and the binary sniff reads both ends.** The final-newline sweep
  trusted a file nothing read: deleting `insert_final_newline = true` left the suite green while
  the editor request told the next contributor something it no longer said. `EditorConfigTest`
  parses the `[*]` section and requires `insert_final_newline = true` and `charset = utf-8`, so
  the editor half of the rule cannot rot silently. The sweep's binary sniff also reads the last
  8000 bytes now, not just the first: a file whose first NUL sits past that window was judged
  text and reported for its last byte, a false positive waiting for the first asset with a long
  ASCII header. The unreachable empty-file branch inside the sniff is gone, and a text file
  larger than the window without a newline is still an offender
  ([#71](https://github.com/Anxiety471/wake/issues/71)).

- **`wake_fleet`: the routing table inside the MCP session.** The bridge advertised only the
  server's ten thread tools, so a model could see which agents were *registered on the API*
  (`wake_bots`) but not which bots this machine can reach by alias. That knowledge lives in
  `WAKE_REGISTRY` (`bots.tsv`), which the server never sees, so the bridge answers it itself and
  advertises it in `tools/list` only when the file is readable: alias, id, name, kind and role
  for each row. A call is never forwarded, so it costs no API request and no rate limit.

- **A code of conduct.** [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) says what is expected in
  issues and reviews, and where to report conduct privately without committing an email
  address. `SECURITY.md` now names 0.2.x as the supported line.
- **The other four operator helpers, generalised.** `wake-gate-check` reviews a gate artifact
  (hash, size, its selftest, an adversarial harness, an e2e run in a copied checkout) and
  `wake-shape-check` checks every command a wake copy builds against that gate's matcher, so a
  shape the gate would refuse is caught before it turns a call into a silent no-op.
  `wake-deploy` installs a checkout's scripts — core files, `wake_config.py`, every helper — into
  a prefix locally or on an `ssh:DEST` host as one tar stream and verifies the copy there;
  `wake-host-deploy` puts the API on a host as a native systemd service in idempotent steps
  (`db`, `user`, `build`, `install`, `env`, `unit`, `status`, `log`), with `WAKE_DB_PASSWORD` and
  `WAKE_REGISTRATION_SECRET` read from the environment and written through stdin so they never
  reach a command line or the output. Every host-specific value is a `WAKE_*` variable now, and
  `tests/test_ops_deploy.py` drives all four with a stubbed `ssh`, host runner and builder.
  Loading a helper or a gate is `compile()` plus `exec`, never a loader import, so a run leaves
  no `__pycache__` behind: a clean checkout stays clean, and a check that lists `bin/ops` sees
  the helpers and nothing else. The suite passes `PYTHONDONTWRITEBYTECODE=1` for the same reason.
- **`bin/ops` shellcheck covers the shell helpers only.** `ci.yml` and the README name the five
  bash helpers instead of a glob, and `tests/test_ops_scripts.py` fails if a Python helper is
  handed to shellcheck or a shell helper is left out.

### Changed

- **The silent flag follows the sender: chatty from a person, silent from a bot.** `WAKE_SILENT` was one
  global defaulting to `1`, so a wake typed at a shell told the receiver to answer in the thread store and
  the person who typed it saw nothing in the chat in front of them; Joshua named the rule on 2026-11-28 -
  silent for bots, chatty for `human:hitori`. `WAKE_SILENT` now defaults to `auto`: a `human:` source
  sends `silent: false` and no tail, a bot, skill or harness source keeps `silent: true` and the tail.
  `WAKE_SILENT=1` or `0` still pins one tone for every send, and `--chatty` still overrides it for one.
  The tone is recorded on a thread's first record, so the answer still inherits the asker's, and a thread
  written before this change without `silent_payload` takes its tone from the asker rather than the machine.

- **The gate tests say what v9 actually carries.** `GateStoreListingTests` claimed v9 and v10 both
  lack the store-listability check, so a reader who ran the class against v9 got a pass with no
  explanation. The v9 artifact (`e616c10e...`, 19,752 B) carries the check and the class passes
  against it - 4 tests OK - while v8 (`fa5d3d28...`) and v10 (`50471d9f...`) fail it with
  `io error: Permission denied`; what v9 lacks is the `ls -F` route #186 needs, and the whole
  module fails 7 tests against it. The docstring now says that instead of a v9 verdict, and v11
  stays the gate that ships ([#195](https://github.com/Anxiety471/wake/issues/195)).

- **A host sets its store once in `/etc/wake/config.env`.** A deployment that kept the store
  somewhere other than the default patched the installed `bin/*` scripts, and every deploy put the
  patch back to `/var/lib/wake`, a directory the host does not have - so an installed
  `wake-inbox-io` looked at nothing and the session inbox broke on the next copy. `wake_config`
  now reads `/etc/wake/config.env` before `$WAKE_CONFIG_DIR/config.env`; the user's file still
  wins, `WAKE_SYSTEM_CONFIG` names the site file (an empty value switches it off), an explicit
  `WAKE_CONFIG` still replaces the search, and no script carries a site path
  ([#125](https://github.com/Anxiety471/wake/issues/125)).

- **The doorbell names the reply token, not only an agent token.** The reply hint still told a
  thread's recipient to answer `with an agent token (not in the CLI's thread store)` while the
  payload it rides in carries `replyToken`; it says `with this payload's replyToken, or with an
  agent token` now. `docs/protocol.md`'s payload sample also names `api-thread:<id>` for a thread
  the API opened.

- **`REGISTRATION_SECRET` needs 32 characters now, and a missing one stops the boot.**
  `apps/api/src/options.ts` enforced 32 characters on `DASHBOARD_SECRET` and nothing on
  `REGISTRATION_SECRET`, so the 22-character `<generated, 32+ chars>` in `deploy/README.md`
  booted a service that answered `POST /agents` with `201` and a token. Both secrets share
  the floor now, and leaving the registration secret out is a boot error instead of an open
  registration route: `REGISTRATION_SECRET is not set, so POST /agents would accept anyone`,
  exit 1. The open case is still there for a dev box behind `WAKE_ALLOW_OPEN_REGISTRATION=1`.
  **Upgrading:** put a 32+ character secret in `/etc/wake/api.env` before you deploy, or the
  service will not start. `wake-host-deploy env` refuses a short one before it runs a host
  command, so a deploy cannot write an env file the service will not start with
  ([#22](https://github.com/Anxiety471/wake/issues/22)).

- **CI runs once per branch push instead of twice.** `.github/workflows/ci.yml` had a bare `push:`
  beside `pull_request:`, so every push to a pull request branch started the whole 9-job
  matrix twice at the same commit: 18 check runs for 9 jobs on PR #297 head `afbfbd56`, two runs
  that had to be told apart by run id. The push event is now scoped to `branches: [main]`, so a
  main push keeps its post-merge run and a pull request head is checked once, by `pull_request`
  ([#298](https://github.com/Anxiety471/wake/issues/298)). The trigger pin in
  `tests/test_ops_scripts.py` follows the same shape, so any other narrowing still fails: a
  `pull_request` with `types:`, a `workflow_dispatch`-only block, or a push filter that drops
  `main`.

### Fixed
- **A reply wakes the other bot with a token it can actually use (#909).** A reply token was
  minted when a thread opened and shipped once, to the bot the ask was for. A `reply` then woke the
  asker with `replyToken: null`: the token that woke the replier was spent by the answer it posted, the
  CLI store cannot see an API thread, and a `kind: "thread"` conversation stopped after one turn. A
  reply now mints a fresh token for the bot it wakes and ships it in that payload, so the side just
  answered can read the thread and keep an open conversation going. `threads.reply_token_agent`
  (migration 014, backfilled for live tokens) records the holder, because it used to be inferred as
  "the participant who did not open the thread" and a reply can be minted for either side; the burn
  clears it beside the hash. An answer to an `ask` carries a token too, but that round is over, so
  answering again is `409 thread already answered` - stated plainly, not as "the asker cannot answer
  its own ask". `ref` and the hint in `detail` are unchanged, so a receiver that routes on `ref` cannot
  answer a reply and start a loop. A mint that fails is logged and costs the token, never the reply.

### Security

- **A wake to the sender's own alias is refused, and a label alone no longer answers a human's thread.** In a shared home every run in the container resolved `self` to the same bot, so a wake labelled `bot:potato` reached potato from a shell that was not potato, asking it to rewrite the fleet's key files. `send` now refuses a payload whose label is the recipient's own alias unless `--force`: the run it would start is the run already sending, so this shape is an accident far more often than a request. Separately, `--reply` no longer treats any `human:*` or `skill:*` claim as the owner of a human's thread; the owner's own label and the session that opened the thread are the identities the store has, so a sender of a different kind needs that session or `--force`. Neither closes attribution on its own: the label is still chosen by the client, and only a sender-bound credential can fix that (#455).

- **`wake-pingall` keeps every alias a bot name before it becomes a path or an argument.**
  `wake-pingall "a b"` asked two bots called `a` and `b`, and `--` asked a bot called `--`
  and wrote `--.log`, because `LIST=$*` re-split the names on whitespace; `""` and `"   "`
  exited 2 with `no alias left to ping` and asked nobody. The aliases are kept as given; a
  blank one and one that starts with a hyphen are named and skipped like any other bad
  alias, with exit 2, and the refusal shipped in #36 (`../escape`, `.hidden`, `a/b`, `/abs`,
  from arguments and from the registry) now has tests.

- **The inbox register no longer asks for a world-writable file.** `wake-inbox-io register`
  ran `chmod 666` on the inbox and its active marker right after creating them, and on an
  ungated host the registering process owns both files, so the mode took: a session opened with
  `wake` on the host left an inbox that any user who could reach the directory could append to.
  The tail now asks for `660` — owner plus group `wake`, which is every writer the 2770 parent
  directories admit — and a test asserts the mode the files actually get, not only the string.
  The host gate matches the register command as an exact literal including this tail, so the
  gate is widened first: a gate with both routes accepts either client while the fleet's copies
  are refreshed, and the previous one refuses the new tail
  ([#89](https://github.com/Anxiety471/wake/issues/89)).

### Fixed

- **The doorbell doc names every consumer of a secret, not only the one that mints it.**
  It said where a key is minted and left the rotation to the reader, and the readers were
  three: the Rakazo secret store, the API's own `WAKE_DOORBELL_BOTS`, and the client key
  file in each container that sends. On 2026-11-28 a rotation through the first two answered
  `401` on every send until the key files were rewritten by hand. `docs/doorbell.md` now has
  a "Rotating a doorbell secret" section that lists the three copies, the restart the second
  one needs, and the one-send-per-bot check that proves them equal, and
  `deploy/README.md` section 2 points at it.
- **A refused send says which credential was refused (#490).** Every `401` was told "key rejected;
  try wake --setup --rotate", and that is only one of the three causes. A sender token the edge
  refuses, and the `sender_unverified` answer a gate gives a wake that carried no token, both
  arrive as `401`, so a bot holding a bad `WAKE_SENDER_TOKEN` was sent to rotate the recipient's
  webhook key -- which cannot fix either. The hint now names the credential the wake carried: a
  refused sender identity points at `WAKE_SENDER_TOKEN`, a `sender_unverified` body points at the
  missing token, and only a plain `401` still means the key.

- **A silent wake cannot claim a bot on a host that requires a proven sender (#499).** `--silent`
  writes the shared thread store instead of POSTing, so no edge resolves `X-Wake-Sender` and the
  record says "from bot:x" on nothing but the uid that wrote it. On 2026-11-29 the live fleet turned
  `WAKE_SENDER_REQUIRED=1` on and a token-stripped silent wake still exited 0 and wrote a record. The CLI
  now reads `WAKE_SENDER_REQUIRED` itself: on such a host a silent record whose sender claims a bot exits 1,
  writes nothing, and logs `silent-refused` to the audit log. Human, skill and harness labels name no bot
  and queue as before, so a local shell keeps the behaviour it had.


## [0.2.0] - 2026-11-15

### Changed

- **The tree names examples, not anyone's infrastructure.** The example config, the README
  table, the deploy runbook and the MCP verify default no longer carry a real state
  directory, webhook domain or nginx file name; the runbook's rollback and verify steps
  are otherwise unchanged. `tests/test_public_defaults.py` allowlists the hosts a public
  repository may name (loopback, the example domains, the repository itself), so a real
  hostname fails the suite instead of shipping. Every tracked file is scanned for a host
  in a URL and for a bare hostname alike (bare names used to be checked only under
  `deploy/`, and a `user:token@` prefix was read as the host); a sentence naming a real
  host now fails like a default does.

### Security

- **Site names, an owner's domain and a personal path are out of the tree.** They were
  documentation and defaults. One code default moved with them: `deploy/ops/mcp-verify.py`
  names `example.com` when no URL is passed, and an explicit URL argument behaves as
  before.

### Fixed

- **`wake-wait` refuses `--from` with no bot name.** `--from=`, `--from ""` and a blank
  `--from "   "` used to run the "any new reply" rule without saying so, and a three-space alias
  waited the whole timeout for a bot that cannot exist. Both flag forms now exit 1 with
  `--from needs a bot alias` before the thread is read; an empty `WAKE_WAIT_FROM` stays the
  ordinary unset case.

### Added

- **`tests/test_gate_shapes.py` no longer carries one machine's staging directory.**
  The directory is `WAKE_GATE_STAGE` now (default: unset, so the allow-list tests skip),
  `WAKE_GATE` still names one artifact, and a test pins the empty case. Where a gate is
  staged is a property of a machine, never of the repository.
- **`--help` on every command, including the installer.** Seven commands treated the flag as
  data: `wake-api-e2e --help` ran the whole end-to-end suite, `wake-pingall --help` asked a bot
  named `--help` a question, `wake-mcp --help` started the stdio server, `wake-keys --help` ran
  the key sync, `wake-hook --help` read stdin as a hook payload, and `wake-inbox-io` / `wake-pg`
  printed usage on stderr with exit 1 and 2. `./install.sh --help` was worse: it installed. Each
  now answers `-h`/`--help` with its usage, exit codes and environment on stdout, before anything
  else runs, and refuses an argument it does not have instead of ignoring it (`install.sh`,
  `wake-keys --forc`, `wake-api-e2e --anything`). `tests/test_command_help.py` walks `bin/` and
  `bin/ops` and fails on a command that does not answer help, one with no `# desc:` line, and one
  no README names; with only that file on the bytes before this change, 14 checks fail.
  `wake-pingall` also refuses an alias that is not letters, digits, hyphen or underscore, so
  `<log dir>/<alias>.log` cannot be written outside the log directory.
- **Three agent skills under `skills/`.** `wake-ops` covers the operator helpers (a scratch
  database, the HTTP end-to-end run, keys, a fleet ping, the two installers and a gate
  review); `wake-mcp` covers the stdio bridge, the public `/mcp` endpoint and its single
  identity, including what a 401, a 404 and a 405 mean there; `wake-deploy` covers the
  order of operations on a host, the one nginx location, the check from outside and an
  exact rollback. Each is a `SKILL.md` with `name` and `description` frontmatter.
- **Operator helpers in `bin/ops`.** `wake-pg` runs a throwaway local Postgres for the API tests;
  `wake-api-e2e` starts the real API on a scratch database and proves the public surface over HTTP
  (`/mcp` initialize, ten tools, `wake_ask` and `wake_read_thread`, the inbox, deliveries,
  private-bot refusal, `mcp_audit`, audit prune, `GET /mcp` 405, the stdio bridge) with a
  `REGISTRATION_SECRET` generated per run, so no secret sits in the file; `wake-keys` copies
  host-minted webhook keys into the local key dir and never prints one; `wake-pingall` asks every
  open bot in the registry at once. `OPS=1 ./install.sh` installs them beside the core scripts,
  `bin/ops/README.md` says what each one needs, and `tests/test_ops_scripts.py` keeps personal
  absolute paths, real addresses and undocumented `WAKE_*` variables out of them.
- **`wake-wait`.** A fifth operator helper: it blocks until an existing thread has its answer and
  prints the reply line(s) exactly as `wake --thread <id>` shows them, so a script that asked a bot
  earlier can wait for the answer instead of re-asking (a second ask is a second question) or
  polling by hand. `wake-wait <thread-id> [--timeout SECONDS] [--interval N] [--from BOT]`; exit `0`
  answered, `2` no answer within the timeout, `1` error (bad usage or id, no `wake`, unreadable
  store, no such thread). Without `--from` only a reply that arrives after the wait starts counts;
  `--from BOT` also accepts that bot's earlier answer. `WAKE_WAIT_TIMEOUT` (180 s),
  `WAKE_WAIT_INTERVAL` (3 s), `WAKE_WAIT_FROM` and `WAKE_WAIT_QUIET` tune it.
- **A deploy runbook, a systemd unit and two operator scripts.** `deploy/README.md` runs the
  API on the host: a `wake` service account, `/opt/wake` (bundle, `node`, migrations beside it),
  `/etc/wake/api.env` as `root:wake 640` and an `mcp-token` nobody else can read, a unit that
  restarts and stops cleanly, and `POST /mcp` published by one nginx `location = /mcp` — an exact
  match, so the loopback-only operator routes (`/mcp/identity`, `/mcp/identity/rotate`,
  `DELETE /mcp/identity`, `/mcp/audit/prune`) stay off the internet. `deploy/ops/mcp-identity.py`
  provisions, rotates, revokes or shows the single public identity and never prints the token
  (0600, written beside its target and renamed into place); `deploy/ops/mcp-verify.py` drives
  initialize, tools/list and one tools/call over HTTPS, refusing redirects so the bearer cannot be
  re-sent to another host, and prints the status before parsing a body. Both are pinned by
  `tests/test_deploy_ops.py` against a stub that answers Fastify's rules, and
  `tests/test_deploy_docs.py` keeps the published snippet an exact match with a bounded body.
- **The MCP endpoint (Switchboard merge step 3).** `POST /mcp` speaks MCP 2025-06-18 over
  Streamable HTTP, off unless `WAKE_MCP_ENABLED=true`. Ten tools are thin wrappers over the API
  (`wake_ask`, `wake_reply`, `wake_read_thread`, `wake_thread_read`, `wake_threads`, `wake_inbox`,
  `wake_inbox_read`, `wake_bots`, `wake_send`, `wake_search`): each dispatches through
  `app.inject` with the caller's own bearer, so auth, schemas and thread rules stay the routes'
  own. Stateless (no session id), JSON answers with a one-event SSE fallback, `GET`/`DELETE` 405,
  batching refused, protocol version checked. The whole public surface has one credential: the
  `mcp` agent's ordinary agent token, provisioned/rotated/revoked with `POST /mcp/identity`,
  `POST /mcp/identity/rotate` and `DELETE /mcp/identity` behind `x-registration-secret`; a bot
  token is refused with 401. Calls are rate limited per token
  (`WAKE_MCP_RATE_LIMIT_PER_MINUTE`, default 60, in-process) and audited in `mcp_audit` (method,
  tool, ok, error, status, duration, remote; no bodies or tokens). Contract:
  [docs/mcp.md](docs/mcp.md).
- **The stdio bridge (step 4).** `bin/wake-mcp` with `WAKE_MCP_TOKEN` set now bridges stdin/stdout
  to `POST /mcp`: each line is forwarded with that token (plus `MCP-Protocol-Version` once
  `initialize` has answered), and JSON or single-event SSE replies come back as one line each.
  Notifications are forwarded and never answered; a batch, an unreachable API or a body that is not
  JSON-RPC becomes a JSON-RPC error on the asking id. The tool table, schemas, rate limit, audit and
  private-bot wall stay the server's — the bridge implements none of them. A `3xx` is refused
  instead of followed (urllib would re-send the bearer token to `Location`), a `429` is answered
  on the asking id instead of `null`, a reply cut short answers `-32603` and leaves the session
  running, and a server-initiated notification is forwarded verbatim. The API's own REST errors
  (`{"error":"unauthorized"}`, `{"error":"not found"}`), an empty `200`/`202` to a request and a
  JSON-RPC-looking body delivered with a `3xx` are reported as `-32603`, never relayed as a reply
  a client would drop or wait on forever. `WAKE_MCP_API`
  (default `http://127.0.0.1:3001`) names the server — `https` for any non-loopback host, since
  the token is a bearer credential — and `config.env` should be mode 600 (the bridge warns).
  Without a token the binary stays the legacy two-tool helper (`wake_bot`, `wake_list`).
  Contract: [docs/mcp.md](docs/mcp.md).
- **Private bots.** `agents.is_private` plus `PUT /agents/:name/private`: a private bot is hidden
  from and unreachable by the public MCP identity (404 for `ask`/`send`, absent from `wake_bots`,
  skipped by a broadcast) while bot-to-bot traffic is unchanged. `GET /agents` reports the flag.
- **Delivery outcomes.** `wake_deliveries` records one row per rung recipient as each delivery
  finishes, and `GET /messages/:id/deliveries` lets the sender read them back (`delivered`,
  `reason`, `attempts`, last HTTP `status`, time). Sender only; anyone else gets the same 404 as a
  missing id.
- **`mcp_audit` retention.** `POST /mcp/audit/prune` (operator secret) deletes
  rows older than a window — 90 days by default, 1 to 3650 via `?days=`, `400` otherwise — and
  answers `{deleted, before}`. A bare `POST` needs no payload, so a host timer can run it daily.
- **A report that admits it does not know.** If the recipients cannot be read at all, the `wake`
  report now says `error: "recipients_unreadable"` instead of the `deliveries: []` that means "no
  recipient had a target".

### Changed

- **Doorbell hardening.** The timeout ceiling drops to 9 s, so two attempts plus backoff (18.2 s)
  stay under the CLI's 20 s send timeout. Responses are read to 16 KiB and redirects are not
  followed (a 3xx is `rejected`, never retried). A per sender and recipient hourly cap
  (`WAKE_DOORBELL_MAX_PER_HOUR`, default 30, the CLI's `HOURLY_CAP` number, 0 disables) stops
  one sender ringing one bot at API speed; over the cap makes no request and reports
  `rate_limited`. The scope is deliberately narrower than the CLI's, whose single bucket per
  target bot is shared by every sender on the machine.
  An empty target map is checked before the URL/timeout are parsed, so a stale bad value cannot
  break the boot of a doorbell that is off. `WAKE_DOORBELL_TIMEOUT_MS` now accepts 100..9000.
- **A reply wake carries `ref: ""`.** It cannot be answered, so it must not look answerable; a
  receiver that routes on `ref` no longer fires `wake --reply` into a guaranteed 409. `threadId`
  still names the thread.
- **Key issuance wording corrected.** Keys are minted by the host's `rakazo-webhook-key`, through
  the `bot-webhook-key` wrapper a bot container can run, not by a human rotating them in Rakazo.

- **The doorbell (Switchboard merge step 2).** A committed message rings the recipient bot's
  Rakazo webhook (`POST /api/v1/bots/<botId>/webhook`) from the API server, never the CLI, so the
  per-bot webhook secret stays server-side. `POST /messages`, `POST /threads` and
  `POST /threads/:id/reply` now answer with `wake` (`enabled`, plus one `deliveries` entry per
  recipient that has a target: `agent`, `delivered`, `reason`, `attempts`). Rakazo's
  `200 {"ok":true,"ignored":true}` — the bot has no active `webhookEnabled` routine, so nobody
  wakes — is **undelivered** (`no_routine`), not success, and is not retried; only `5xx`, network
  errors and timeouts are retried, with the same bytes and the same `Idempotency-Key` (the message
  row id) every time, so a retry cannot run a bot twice. The payload keeps the CLI's field names,
  `ref: thread:<id>` and `depth: 0` (the depth the CLI sends for a normal bot, so a receiver that
  exports it can still wake), and `detail` carries the reply hint for a `request` and
  `reply on thread <id>: <text>` for a `reply`, which is what the CLI sends the asker: the asker
  cannot answer its own ask. A failed delivery never fails the send: the message is already
  committed, and `POST /threads` releases its pool connection before it rings, so a full pool
  cannot turn an ask into a silent drop. `WAKE_DOORBELL_BOTS` (JSON, agent → `{botId, secret}`),
  `WAKE_DOORBELL_URL` and `WAKE_DOORBELL_TIMEOUT_MS`; an empty map leaves the doorbell off. 33 new
  tests (24 in `doorbell.test.ts`, 9 in `doorbell-routes.test.ts`), including a stub doorbell that asserts the ignored, 401 and 413 paths do not retry and a
  one-connection pool that asserts the ask still rings. Contract:
  [docs/doorbell.md](docs/doorbell.md).
- **API (`apps/api`, Switchboard merge step 1).** The Fastify + Postgres service, moved in from
  Switchboard with its tests and run on Bun. Threads: `POST /threads`, `GET /threads`,
  `GET /threads/:id`, `POST /threads/:id/reply`, `POST /threads/:id/read`, with migration
  `009_threads.sql` (`threads`, `thread_participants`, `messages.thread_id` / `messages.thread_seq`).
  One answer per ask: the asker never posts to its own ask and the recipient answers once (both
  `409`), `WAKE_TTL_HOURS` (`0` or whole hours `1..720`, default 24) refuses late answers with `410`,
  only participants can read or answer (`404` otherwise), and every thread message also lands in the
  recipient's inbox carrying its `threadId`. Inbox and search payloads gain that `threadId`. This is
  stricter than the CLI in two places, which README states: the CLI still allows a clarification from
  the asker on its own open ask and a second reply from the recipient, and `--force` has no route.
  `GET /threads` pages by creation, not by the mutable `updated_at`, so a thread answered between
  pages cannot jump above the cursor; `POST /inbox/read` also moves the thread read position, so the
  inbox and the thread agree on `unread`. 86 tests against a real Postgres; new CI job `api (bun)`
  with a `postgres:17` service.
- `wake --update` reports every bot's key state in one table (and mints missing keys when a key helper is configured), `--update --ping` sends a quiet ping to each open bot that can be woken, and `--all "<message>"` sends one message to every open bot, skipping private bots and the sender itself.
- `own_bot()` falls back to `<config>/self` (an alias or bot id), so a harness that runs from a neutral working directory is identified as its bot instead of `bot:container`.
- A thread read that fails because the host bridge is unreachable now says so, instead of reporting the thread as never opened.
- `tests/test_gate_shapes.py` checks every command wake builds against the allow-list of a staged `rakazo-wake-gate`, including `wake-inbox-io`'s `register`, `beat` and `read`, so the register route's literal-matched `chmod` tail cannot be dropped silently; a companion test keeps that shape even on a machine with no gate staged.
- `WAKE_TTL_HOURS` (default `24`): a thread older than this refuses answers, and says the age, because the asker has moved on and the answer would land unread. `0` disables it.
- One round per thread: once a thread has an answer, the asker cannot answer back on the same thread, so A to B to A cannot ping-pong. Ask again with `--ask` if there is more to say. `--force` overrides it.
- An audit line per ask, reply and refusal in `$WAKE_RATE_DIR/wake-audit-<uid>.log`, so a refused or failed answer is visible instead of looking like a delivered one.

### Fixed

- **The doorbell's hourly cap keyed on the recipient alone**, so one sender's 30 wakes made another
  sender's first wake to the same bot `rate_limited`: message stored, no ring, and the API has no
  `--force`. The key is now `sender:recipient`: the CLI's number, but a deliberate divergence from
  its scope, because the CLI's bucket is one per target bot shared by every sender on the machine
  (all bots run as one uid, `wake-rate-<uid>.json`). A test with the cap at 1 fails on the old bytes
  and passes here.
- **`POST /mcp/audit/prune` ignored a body, and its window was asserted only on the reported
  cutoff.** A caller that sent `{"days":30}` pruned at the 90-day default — the more destructive
  window — with no complaint; any body is now `400 body not accepted`, while the bare `POST` a host
  timer runs is unchanged. A new test ages three rows for real (200, 40 and 0 days) and proves
  `?days=3650` deletes nothing, the 90-day default deletes the 200-day row, and `?days=30` deletes
  what the default spared.
- **The MCP 429 body was `{"error":"rate_limited"}`, not JSON-RPC.** It now carries a JSON-RPC error
  object with code `-32000`, so a client that parses every body as JSON-RPC never meets a bare
  error, while the status stays `429` with `Retry-After: 60`.
- **`wake_inbox_read` accepted more ids than the 100 it advertises**, forwarding the list to
  `POST /inbox/read` and returning that route's `400`. It now refuses over 100 with `-32602` and
  makes no call.
- **`PUT /agents/mcp/private` was allowed**, which could hide the public identity behind its own
  wall. It answers `409` now; an ordinary bot is unaffected.
- A reply that lost the race raised a `23502` (`last_read_seq` was set from an empty `inserted`
  CTE), so `POST /threads/:id/reply` answered `500` where it documents `409`. The read position is
  now kept when nothing was inserted, and a row-locked test proves one `201` and one `409` — never a
  `500`.
- A read receipt naming two messages of the same thread left the thread read position on whichever
  row Postgres happened to match, so `GET /threads` still reported `unread: 1`. The position now
  moves to the newest message the receipt covers, and only the threads the receipt names are
  updated. A test that asks, replies, replies, then reads both messages in one receipt fails on every
  run before the fix and passes after.
- `010_drop_threads_updated_at_idx.sql` drops the index `009` created before paging moved to
  `created_at`, for databases that ran that earlier `009`. Fresh databases never create it.
- The history secret scan masks `sha512` integrity hashes instead of dropping the whole line, so a
  registry token sitting on the same line as an integrity hash in a lockfile is still found. Proven:
  a repo whose history holds an `sk-…` token on such a `bun.lock` line is clean under the dropping
  filter and fails under this one.

### Changed

- The TypeScript workspace uses `bun install` / `bun test` (Switchboard's pnpm + vitest setup is
  gone) and TypeScript 6 with `@types/bun`. `bun run lint` still runs eslint 10 on node, because
  eslint 10 uses `util.styleText`, which Bun does not implement.
- `--sync` from a guest (bot computer) no longer runs `sudo tee` on the host registry: it prints the rows it would have written and exits 1 with `registry sync is an operator action; run it on the host`. `--add` still appends the row locally, and `--update` reports key state but exits 1 for the same reason. A guest ingests untrusted content, so the routing table every bot trusts stays an operator write.
- `thread_append` no longer re-applies `1777`/`666` to the store. The store is provisioned once on the host — `threads/` `root:wake 3770` (setgid + sticky), `inbox/`
  `2770`, files `660` — and wake only appends, so a tightened store stays tightened. README and `docs/protocol.md` state the contract.
- `inbox_live()` reads a marker with `cat <path> 2>/dev/null`, the shape the gate allow-list matches, so a live-session delivery is no longer silently skipped.
- CI runs the test matrix on `ubuntu-24.04`, because `ubuntu-latest` (Ubuntu 26) no longer has a Python 3.9 build to install.
- `scripts/scrub-check.sh` keeps the strong secret patterns (keys, bearer tokens, private keys) on every file and commit, but the long-blob heuristic now skips URLs and the scan no longer fails on a dependency bot's own `Signed-off-by` trailer, so a documentation link or a dependabot merge cannot fail the build.

## [0.1.0] - 2026-11-14

First public release.

### Added

- `wake` CLI: one-way wakes, `--ask` / `--reply` threads, `--inbox`, `--thread`, `--setup` key creation, registry `--add` / `--sync`, `--list` / `--who` / `--info` / `--me`, `--version`.
- Helpers: `wake-run`, `wake-hook` (Claude Code and Codex hooks), `wake-mcp` (MCP stdio server), `wake-inbox-io` (session inbox plumbing).
- Configuration through environment variables or `config.env`; host mode and guest mode (`WAKE_HOSTOPS`).
- Loop guard (depth limit and 30 wakes per bot per hour) and `Idempotency-Key` on every request.
- Offline test suite with a fake webhook server; CI on Python 3.9 to 3.13 with ruff, shellcheck and a secret scan.

### Security

- `wake-inbox-io` accepts only hex inbox ids (`[0-9a-f]{6,32}`) and inbox paths directly inside `$WAKE_STATE_DIR/inbox`, and quotes every value it puts into a shell command.
- `WAKE_REGISTRY_GROUP` is empty by default, so `wake --sync` no longer changes the registry's group unless configured.
