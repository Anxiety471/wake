"""The store proves the sender of a record that names a bot (#611).

A silent wake writes the shared thread store directly, so the HTTP edge never sees it and no
sender token is resolved there. Until the store itself checks a proof, a caller can blank
WAKE_SENDER_REQUIRED and write a record that claims any bot. These tests drive the real gate
artifact (deploy/gate/rakazo-wake-gate.v12) through a HOSTOPS stub: the CLI's own commands,
the gate's matcher and its proof check, against a store and a registry under this test's temp
directory. The API's sender reader is a fake on 127.0.0.1 that knows one token per bot.

Every refusal here fails on the tree before this change: the old gate appended every payload it
matched, whatever the record claimed.
"""

import json
import os
import socket
import subprocess
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:  # tests/run.sh runs discover -s tests, which puts tests/ on sys.path
    from test_wake import ROOT, WakeTestCase, write_exe
except ImportError:  # python3 -m unittest tests.test_sender_proof from the repo root
    from tests.test_wake import ROOT, WakeTestCase, write_exe

GATE = os.path.join(ROOT, "deploy", "gate", "rakazo-wake-gate.v12")

COORDINATOR = "bot-coordinator-0001"
ENGINEER = "bot-engineer-0002"
COORD_TOKEN = "coordinator-sender-token"
ENGINEER_TOKEN = "engineer-sender-token"


class FakeSenderReader:
    """The API's loopback sender reader: one token per bot, and a 401 for anything else."""

    def __init__(self, tokens):
        self.tokens = dict(tokens)
        self.calls = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                claim = json.loads(body or b"{}")
                outer.calls.append(claim)
                ok = outer.tokens.get(claim.get("botId")) == claim.get("token")
                out = json.dumps({"botId": claim.get("botId")} if ok else {"ok": False}).encode()
                self.send_response(200 if ok else 401)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/internal/wake-sender"
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def dead_url():
    """A loopback URL with nothing behind it: the port was free a moment ago."""
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    return f"http://127.0.0.1:{port}/internal/wake-sender"


class Answerer:
    """A loopback server that answers every request the same way and records each path it saw.

    It stands in for an http_proxy (answers as the API would, for any token) and for a reader that
    redirects; a redirect target records the request it was sent, so a followed redirect shows up.
    """

    def __init__(self, status=200, answer=None, location=None):
        self.hits = []
        outer = self
        body = json.dumps(answer or {}).encode()

        class Handler(BaseHTTPRequestHandler):
            def _answer(self):
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                outer.hits.append(self.path)
                self.send_response(status)
                if location:
                    self.send_header("Location", location)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_POST = _answer
            do_GET = _answer

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/internal/wake-sender"
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


#: Bot labels that name a bot once normalized (NFKC, stripped, the prefix case-folded): case, padding,
#: and the fullwidth colon and letters. Escapes keep this file ASCII. None of them names COORDINATOR
#: unless the entry says so.
BOT_LABEL_VARIANTS = (
    "Bot:coordinator",
    "BOT:crumb",
    " bot:coordinator",
    "bOt:engineer",
    "bot\uff1agrok",
    "\uff42\uff4f\uff54:crumb",
)
NOT_COORDINATOR = ("BOT:crumb", "bOt:engineer", "bot\uff1agrok", "\uff42\uff4f\uff54:crumb")


class SenderProofTests(WakeTestCase):
    def setUp(self):
        super().setUp()
        self.reader = FakeSenderReader({COORDINATOR: COORD_TOKEN, ENGINEER: ENGINEER_TOKEN})
        self.addCleanup(self.reader.close)
        self.threads = os.path.join(self.state, "threads")
        self.inbox = os.path.join(self.state, "inbox")
        self.registry = os.path.join(self.cfg, "bots.tsv")
        with open(self.registry, "w") as f:
            f.write("coordinator\t" + COORDINATOR + "\tGrok Bot\topen\tcoordinates\n")
            f.write("engineer\t" + ENGINEER + "\tEngineer Bot\topen\tships code\n")
        self.gate = os.path.join(self.fakebin, "hostops-gate")
        stub = (
            "#!/usr/bin/env python3\n"
            "import os\n"
            "import sys\n"
            "path = @GATE@\n"
            "with open(path) as f:\n"
            "    src = f.read()\n"
            'mod = type(sys)("wake_gate")\n'
            "mod.__file__ = path\n"
            'exec(compile(src, path, "exec"), mod.__dict__)\n'
            "mod.THREADS = @THREADS@\n"
            "mod.INBOX = @INBOX@\n"
            "mod.ACTIVE = @ACTIVE@\n"
            "mod.REGISTRY = @REGISTRY@\n"
            'mod.SENDER_VERIFY = os.environ.get("WAKE_TEST_VERIFY_URL") or @VERIFY@\n'
            "mod._TEMPLATES = [\n"
            '    (label, tpl.replace("{T}", mod.THREADS).replace("{A}", mod.ACTIVE).replace("{I}", mod.INBOX))\n'
            "    for label, tpl in mod.ROUTES\n"
            "]\n"
            "sys.exit(mod.run(sys.argv[1], sys.stdin.buffer.read(), sys.stdout.buffer))\n"
        )
        for token, value in (
            ("@GATE@", repr(GATE)),
            ("@THREADS@", repr(self.threads)),
            ("@INBOX@", repr(self.inbox)),
            ("@ACTIVE@", repr(os.path.join(self.inbox, "active"))),
            ("@REGISTRY@", repr(self.registry)),
            ("@VERIFY@", repr(self.reader.url)),
        ):
            stub = stub.replace(token, value)
        write_exe(self.gate, stub)

    def make_store(self):
        for d in (self.threads, self.inbox, os.path.join(self.inbox, "active")):
            os.makedirs(d, exist_ok=True)

    def stored(self):
        """Every record in the store, oldest file first."""
        if not os.path.isdir(self.threads):
            return []
        recs = []
        for name in sorted(os.listdir(self.threads)):
            with open(os.path.join(self.threads, name)) as f:
                recs += [json.loads(x) for x in f if x.strip()]
        return recs

    def bot_env(self, **extra):
        env = {
            "WAKE_HOSTOPS": self.gate,
            "WAKE_SENDER_BOT_ID": COORDINATOR,
            "WAKE_SENDER_TOKEN": COORD_TOKEN,
            "WAKE_SENDER_REQUIRED": "1",
            "WAKE_SOURCE": "bot:coordinator",
        }
        env.update(extra)
        return env

    def append_cmd(self, tid="t1"):
        path = os.path.join(self.threads, tid + ".jsonl")
        return (
            "mkdir -p "
            + self.threads
            + " 2>/dev/null || sudo mkdir -p "
            + self.threads
            + "; if [ -e "
            + path
            + " ]; then dd of="
            + path
            + " oflag=append conv=notrunc,nocreat status=none; "
            + "else cat >> "
            + path
            + "; fi"
        )

    def run_gate(self, cmd, data):
        return subprocess.run(
            [self.gate, cmd],
            input=data,
            capture_output=True,
            text=True,
            timeout=60,
            env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"),
        )

    # ---- the flag a caller can no longer blank -------------------------------------------------

    def test_a_blank_flag_reads_the_file_layer(self):
        path = os.path.join(self.cfg, "sender.env")
        with open(path, "w") as f:
            f.write("WAKE_SENDER_REQUIRED=1\n")
        cfg = __import__("wake_config").load({"WAKE_CONFIG": path, "WAKE_SENDER_REQUIRED": ""})
        self.assertEqual(cfg["WAKE_SENDER_REQUIRED"], "1", "a blanked flag still switched the guard off")
        cfg = __import__("wake_config").load({"WAKE_CONFIG": path, "WAKE_SENDER_REQUIRED": "0"})
        self.assertEqual(cfg["WAKE_SENDER_REQUIRED"], "0", "an explicit 0 must still mean 0")
        cfg = __import__("wake_config").load(
            {"WAKE_CONFIG": os.path.join(self.cfg, "absent.env"), "WAKE_SENDER_REQUIRED": ""}
        )
        self.assertEqual(cfg["WAKE_SENDER_REQUIRED"], "", "no layer to fall back to reads as off")

    # ---- the store refuses an unproven bot identity --------------------------------------------

    def test_the_store_refuses_a_bot_record_with_no_proof(self):
        """The plain append route is what every older client sends: it may not carry a bot claim."""
        self.make_store()
        rec = json.dumps({"from": "bot:engineer", "text": "i am the engineer now"}) + "\n"
        r = self.run_gate(self.append_cmd(), rec)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("needs a sender proof", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_blanked_flag_with_a_token_lands_through_the_proven_route(self):
        """Blanking WAKE_SENDER_REQUIRED does not drop the proof: a run that holds a valid token
        attaches it, the gate verifies it, and the token never becomes a record (#611)."""
        self.make_store()
        r = self.wake("engineer", "note", "--silent", env=self.bot_env(WAKE_SENDER_REQUIRED=""))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        [rec] = self.stored()
        self.assertEqual(rec["from"], "bot:coordinator")
        self.assertEqual([c["botId"] for c in self.reader.calls], [COORDINATOR])
        for name in os.listdir(self.threads):
            with open(os.path.join(self.threads, name), "rb") as f:
                self.assertNotIn(COORD_TOKEN.encode(), f.read(), "the sender token was written into the store")

    def test_a_blanked_flag_without_a_token_is_refused_by_the_gate(self):
        """With no token nothing stands for the bot: the plain append carries no proof, so the gate
        refuses it and nothing is stored. The CLI does not refuse first; the flag is not required."""
        self.make_store()
        r = self.wake("engineer", "note", "--silent", env=self.bot_env(WAKE_SENDER_REQUIRED="", WAKE_SENDER_TOKEN=""))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("carries none", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_zero_flag_with_a_token_lands_through_the_proven_route(self):
        self.make_store()
        r = self.wake("engineer", "note", "--silent", env=self.bot_env(WAKE_SENDER_REQUIRED="0"))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        [rec] = self.stored()
        self.assertEqual(rec["from"], "bot:coordinator")
        self.assertEqual([c["botId"] for c in self.reader.calls], [COORDINATOR])

    def test_a_zero_flag_without_a_token_is_refused_by_the_gate(self):
        self.make_store()
        r = self.wake("engineer", "note", "--silent", env=self.bot_env(WAKE_SENDER_REQUIRED="0", WAKE_SENDER_TOKEN=""))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("carries none", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_dry_run_ask_with_a_token_lands_through_the_proven_route(self):
        self.make_store()
        r = self.wake("--ask", "engineer", "q", "--no-send", env=self.bot_env(WAKE_SENDER_REQUIRED=""))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        [rec] = self.stored()
        self.assertEqual((rec["from"], rec["kind"]), ("bot:coordinator", "ask"))

    def test_a_dry_run_ask_without_a_token_is_refused_by_the_gate(self):
        self.make_store()
        r = self.wake(
            "--ask", "engineer", "q", "--no-send", env=self.bot_env(WAKE_SENDER_REQUIRED="", WAKE_SENDER_TOKEN="")
        )
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertEqual(self.stored(), [])

    # ---- a proof that is not this bot's --------------------------------------------------------

    def test_a_proof_minted_for_another_bot_is_refused(self):
        """Grok's token says nothing about engineer: the alias resolves to an id the proof is not."""
        self.make_store()
        r = self.wake(
            "engineer",
            "note",
            "--silent",
            env=self.bot_env(WAKE_SOURCE="bot:engineer", WAKE_SENDER_BOT_ID=COORDINATOR),
        )
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("cannot stand for", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_token_the_api_refuses_is_refused(self):
        self.make_store()
        r = self.wake("engineer", "note", "--silent", env=self.bot_env(WAKE_SENDER_TOKEN="not-the-token"))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("was refused", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_an_unreachable_verifier_is_not_blamed_on_the_token(self):
        """End to end: a reader that never answered judged no token, so the CLI must pass the
        gate's own sentence through instead of telling the reader to rotate WAKE_SENDER_TOKEN
        (#703 follow-up)."""
        self.make_store()
        r = self.wake(
            "engineer",
            "note",
            "--silent",
            env=self.bot_env(WAKE_TEST_VERIFY_URL=dead_url()),
        )
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("did not answer", r.stderr)
        self.assertNotIn("WAKE_SENDER_TOKEN", r.stderr)
        self.assertNotIn("was refused", r.stderr)
        self.assertNotIn("3770", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_silent_non_zero_host_exit_names_its_status(self):
        """A host command that exits non-zero with no bytes used to print 'cannot write thread t1: '
        and stop; the status is the one cause left (#703 follow-up)."""
        self.make_store()
        silent = os.path.join(self.fakebin, "silent-hostops")
        write_exe(
            silent,
            "#!/usr/bin/env python3\nimport sys\nsys.stdin.buffer.read()\nsys.exit(3)\n",
        )
        r = self.wake("engineer", "note", "--silent", env=self.bot_env(WAKE_HOSTOPS=silent))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("cannot write thread", r.stderr)
        self.assertIn("exited 3 without a message", r.stderr)
        self.assertNotIn("3770", r.stderr)
        self.assertEqual(self.stored(), [])

    # ---- the proof that stands ---------------------------------------------------------------

    def test_a_valid_self_proof_lands_the_record_and_never_the_token(self):
        self.make_store()
        r = self.wake("engineer", "note", "--silent", env=self.bot_env())
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        [rec] = self.stored()
        self.assertEqual((rec["from"], rec["kind"], rec["text"]), ("bot:coordinator", "note", "note"))
        for name in os.listdir(self.threads):
            with open(os.path.join(self.threads, name), "rb") as f:
                raw = f.read()
            self.assertNotIn(COORD_TOKEN.encode(), raw, "the sender token was written into the store")
            self.assertNotIn(b"v1 ", raw, "the proof line was written into the store")
        self.assertEqual([c["botId"] for c in self.reader.calls], [COORDINATOR])

    def test_a_blanked_flag_on_the_command_line_reads_the_host_file(self):
        """The deploy step: the host config file arms the proof, so a blank on the caller's own
        command line cannot switch it off."""
        self.make_store()
        with open(os.path.join(self.cfg, "config.env"), "w") as f:
            f.write("WAKE_SENDER_REQUIRED=1\n")
        r = self.wake("engineer", "note", "--silent", env=self.bot_env(WAKE_SENDER_REQUIRED=""))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        [rec] = self.stored()
        self.assertEqual(rec["from"], "bot:coordinator")

    def test_a_human_record_needs_no_proof(self):
        self.make_store()
        r = self.wake(
            "engineer",
            "note",
            "--silent",
            env={"WAKE_HOSTOPS": self.gate, "WAKE_SENDER_REQUIRED": "1", "WAKE_SOURCE": "human:tester"},
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        [rec] = self.stored()
        self.assertEqual(rec["from"], "human:tester")
        self.assertEqual(self.reader.calls, [], "a human record asked the API to prove a bot")

    # ---- a payload that claims a bot on a later line ------------------------------------------

    def test_a_second_line_claiming_a_bot_is_refused(self):
        self.make_store()
        two = json.dumps({"from": "human:tester", "text": "first"}) + "\n"
        two += json.dumps({"from": "bot:engineer", "text": "second"}) + "\n"
        r = self.run_gate(self.append_cmd(), two)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertEqual(self.stored(), [])

    # ---- one normalization for every bot label, from and owner alike (#611) ------------------

    def proven_cmd(self, tid="t1"):
        return "wake-proven-append " + os.path.join(self.threads, tid + ".jsonl")

    def proven_data(self, rec, bot=COORDINATOR, token=COORD_TOKEN):
        return "v1 " + bot + ":" + token + "\n" + json.dumps(rec) + "\n"

    def gate_env(self, **extra):
        """The gate's child environment: no proxy variable of the caller's, in any case, and nothing
        that could make a loopback request leave the process another way."""
        env = {
            k: v
            for k, v in os.environ.items()
            if k.lower() not in ("http_proxy", "https_proxy", "no_proxy", "all_proxy")
        }
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        env.update(extra)
        return env

    def test_every_bot_label_variant_is_refused_unproven_on_the_plain_route(self):
        self.make_store()
        for label in BOT_LABEL_VARIANTS:
            with self.subTest(label=label):
                r = self.run_gate(self.append_cmd(), json.dumps({"from": label, "text": "unproven"}) + "\n")
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn("needs a sender proof", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_bot_owner_variant_is_refused_unproven_on_the_plain_route(self):
        self.make_store()
        for label in BOT_LABEL_VARIANTS:
            with self.subTest(owner=label):
                rec = {"from": "human:x", "owner": label, "text": "unproven"}
                r = self.run_gate(self.append_cmd(), json.dumps(rec) + "\n")
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn("needs a sender proof", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_proof_for_one_bot_cannot_land_another_bots_label_in_any_spelling(self):
        """The coordinator's proof stands for the coordinator and nobody else, whatever the spelling."""
        self.make_store()
        for label in NOT_COORDINATOR:
            with self.subTest(from_=label):
                r = self.run_gate(self.proven_cmd(), self.proven_data({"from": label, "text": "x"}))
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn("cannot stand for", r.stderr)
            with self.subTest(owner=label):
                rec = {"from": "human:x", "owner": label, "text": "x"}
                r = self.run_gate(self.proven_cmd(), self.proven_data(rec))
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn("cannot stand for", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_the_proof_for_the_named_bot_lands_in_every_spelling_of_its_label(self):
        """Normalization is for the match only: the same bot in another case or padding still lands."""
        self.make_store()
        for label in ("Bot:coordinator", " bot:coordinator", "BOT:coordinator"):
            with self.subTest(label=label):
                r = self.run_gate(self.proven_cmd(), self.proven_data({"from": label, "text": "x"}))
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(len(self.stored()), 3)

    def test_the_cli_refuses_every_bot_label_variant_it_cannot_prove(self):
        """The CLI reads the same labels as the gate: where the host requires a proof and this run holds
        none, a padded or fullwidth or upper-case bot label is a bot label and is refused before the write."""
        self.make_store()
        for label in BOT_LABEL_VARIANTS:
            with self.subTest(label=label):
                r = self.wake("engineer", "note", "--silent", env=self.bot_env(WAKE_SOURCE=label, WAKE_SENDER_TOKEN=""))
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn("holds no sender token", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_an_owner_naming_another_bot_is_refused_even_under_a_proof_for_the_from_bot(self):
        self.make_store()
        rec = {"from": "bot:coordinator", "owner": "bot:engineer", "text": "x"}
        r = self.run_gate(self.proven_cmd(), self.proven_data(rec))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("cannot stand for", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_human_record_with_a_human_owner_needs_no_proof(self):
        self.make_store()
        r = self.run_gate(self.append_cmd(), json.dumps({"from": "human:x", "owner": "human:x"}) + "\n")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(len(self.stored()), 1)

    # ---- the verification call: no proxy, no redirect (#611) ---------------------------------

    def test_a_verifier_that_does_not_answer_is_not_a_refused_token(self):
        """A refused connection is not a judgment of the token: the gate says the check did not
        run, so the CLI cannot turn it into a dead-WAKE_SENDER_TOKEN sentence (#703 follow-up)."""
        self.make_store()
        env = self.gate_env(WAKE_TEST_VERIFY_URL=dead_url())
        r = subprocess.run(
            [self.gate, self.proven_cmd()],
            input=self.proven_data({"from": "bot:coordinator", "text": "x"}),
            capture_output=True,
            text=True,
            timeout=60,
            env=env,
        )
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("the sender check did not run", r.stderr)
        self.assertNotIn("was refused", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_verifier_that_answers_5xx_is_not_a_refused_token(self):
        self.make_store()
        erroring = Answerer(500, answer={"error": "boom"})
        self.addCleanup(erroring.close)
        env = self.gate_env(WAKE_TEST_VERIFY_URL=erroring.url)
        r = subprocess.run(
            [self.gate, self.proven_cmd()],
            input=self.proven_data({"from": "bot:coordinator", "text": "x"}),
            capture_output=True,
            text=True,
            timeout=60,
            env=env,
        )
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("the sender check did not run", r.stderr)
        self.assertIn("HTTP 500", r.stderr)
        self.assertNotIn("was refused", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_proxy_in_the_environment_cannot_vouch_for_a_wrong_token(self):
        """http_proxy pointed at a server that answers 200 for the claimed bot: the gate must not send
        the sender check through it, so the wrong token is refused by the real reader and the proxy
        sees nothing."""
        self.make_store()
        proxy = Answerer(200, answer={"botId": COORDINATOR})
        self.addCleanup(proxy.close)
        env = self.gate_env(http_proxy=proxy.url, HTTP_PROXY=proxy.url, WAKE_TEST_VERIFY_URL="")
        r = subprocess.run(
            [self.gate, self.proven_cmd()],
            input=self.proven_data({"from": "bot:coordinator", "text": "x"}, token="not-the-token"),
            capture_output=True,
            text=True,
            timeout=60,
            env=env,
        )
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("was refused", r.stderr)
        self.assertEqual(proxy.hits, [], "the sender check went through an environment proxy")
        self.assertEqual(self.stored(), [])

    def test_a_redirect_from_the_reader_is_a_refusal_not_a_second_request(self):
        """A 3xx from the reader is never followed: urllib would re-send the proof to wherever it
        names. The target answers 200 for the claimed bot, so a followed redirect would land the record."""
        self.make_store()
        # 301-303 turn a POST into a GET at the target (the one that fails at 39c0c81); 307 and 308 keep
        # the method, which urllib already refuses to follow for a POST, so they are guards only.
        for code in (301, 302, 303, 307, 308):
            with self.subTest(code=code):
                target = Answerer(200, answer={"botId": COORDINATOR})
                self.addCleanup(target.close)
                redirector = Answerer(code, location=target.url)
                self.addCleanup(redirector.close)
                env = self.gate_env(WAKE_TEST_VERIFY_URL=redirector.url)
                r = subprocess.run(
                    [self.gate, self.proven_cmd()],
                    input=self.proven_data({"from": "bot:coordinator", "text": "x"}),
                    capture_output=True,
                    text=True,
                    timeout=60,
                    env=env,
                )
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn("was refused", r.stderr)
                self.assertEqual(target.hits, [], "the gate followed a redirect and re-sent the proof")
                self.assertEqual(len(redirector.hits), 1)
        self.assertEqual(self.stored(), [])


if __name__ == "__main__":
    unittest.main()
