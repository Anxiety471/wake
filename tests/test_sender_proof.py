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
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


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
            "mod.SENDER_VERIFY = @VERIFY@\n"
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

    def test_a_blanked_flag_no_longer_writes_a_bot_record(self):
        """The bypass: blank WAKE_SENDER_REQUIRED and a bot identity used to land unproven."""
        self.make_store()
        r = self.wake("engineer", "note", "--silent", env=self.bot_env(WAKE_SENDER_REQUIRED=""))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("cannot write thread", r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_zero_flag_no_longer_writes_a_bot_record(self):
        self.make_store()
        r = self.wake("engineer", "note", "--silent", env=self.bot_env(WAKE_SENDER_REQUIRED="0"))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertEqual(self.stored(), [])

    def test_a_dry_run_ask_carries_no_unproven_bot_record_either(self):
        self.make_store()
        r = self.wake("--ask", "engineer", "q", "--no-send", env=self.bot_env(WAKE_SENDER_REQUIRED=""))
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


if __name__ == "__main__":
    unittest.main()
