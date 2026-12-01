"""Shared settings for the wake scripts.

Every setting is read from the environment first, then from a KEY=VALUE file
($WAKE_CONFIG, default $WAKE_CONFIG_DIR/config.env, default ~/.config/wake/config.env), then
from the host site file ($WAKE_SYSTEM_CONFIG, default /etc/wake/config.env; an empty value
switches that layer off),
then falls back to the default below. An empty value in the environment counts as set, except
in the keys listed in BLANK_FALLS_THROUGH: a blank one there reads as unset, so a caller
cannot switch a policy flag off by clearing it (#611).
"""

import os

VERSION = "0.2.0"

#: Site settings every account on a host shares, read before the user's config file so a
#: deployment sets WAKE_STATE_DIR (and friends) once and a keep-the-scripts deploy cannot
#: take the store with it. WAKE_CONFIG overrides this; the user's config wins over it.
SYSTEM_CONFIG = "/etc/wake/config.env"

DEFAULTS = {
    "WAKE_API_BASE": "",  # e.g. https://bots.example.com/api/v1/bots ; POST {base}/{bot-id}/webhook
    "WAKE_MCP_API": "http://127.0.0.1:3001",  # API base for the wake-mcp stdio bridge: POST {api}/mcp
    "WAKE_MCP_TOKEN": "",  # the mcp identity's token; empty leaves wake-mcp the legacy two-tool helper
    "WAKE_API": "",  # wake API root for the CLI: POST {api}/threads/ID/reply ; empty = no API call
    "WAKE_AGENT_TOKEN": "",  # the token of this bot; empty = --reply cannot answer an API thread
    "WAKE_REPLY_TOKEN": "",  # a thread's reply token from the doorbell payload; answers that thread once
    # This bot's own sender credential, minted on the host as Secret kind "sender:<botId>" and
    # exported per run beside WAKE_SENDER_BOT_ID. Sent as X-Wake-Sender so the edge can prove the
    # sender; empty keeps today's unverified label.
    "WAKE_SENDER_TOKEN": "",
    "WAKE_SENDER_BOT_ID": "",  # which bot this run is, exported by the platform per command
    "WAKE_STATE_DIR": "/var/lib/wake",  # shared threads/ and inbox/ live here (on the host)
    "WAKE_HOSTOPS": "",  # executable: runs its one argument as a shell command on the host, stdin passed through
    "WAKE_KEY_HELPER": "wake-webhook-key",  # creates/rotates webhook keys: has-key ID | ID [--rotate] | enable-bot ID
    "WAKE_GROUP": "wake",  # group that may read key files; used by the `sg` fallback
    "WAKE_REGISTRY_GROUP": "",  # group given to the host copy of the registry by --sync; empty = leave the group alone
    "WAKE_RATE_DIR": "/tmp",  # where the per-uid rate log wake-rate-<uid>.json is kept
    "WAKE_BOT": "coordinator",  # default bot for wake-hook, wake-run and the legacy `wake <source> <event>` form
    # auto (the default) follows the sender: silent from a bot or agent session, which answers
    # someone else and ends its turn, and chatty from human:, which reads the answer in that chat.
    # 1 forces silent for every sender, 0 forces chatty; --chatty overrides either for one send.
    # An empty value reads as auto, which is the default: the sender decides.
    # --silent is a different flag: it starts no run at all, so this one never applies.
    "WAKE_SILENT": "auto",
    # Set to 1 on a host where the fleet requires a proven sender (the same value the API reads).
    # A wake that starts no run writes the shared thread store directly, with no edge to resolve a
    # sender token, so this is what tells the CLI that such a record may not claim a bot (#499).
    "WAKE_SENDER_REQUIRED": "",
}


#: Settings where an empty value in the environment means unset, not "set to empty". A policy flag
#: a caller can blank is a flag a caller can switch off, so a blank one reads the file layer like
#: an unset one (#611). Every other key keeps the older rule, which is what lets a test run turn
#: WAKE_SYSTEM_CONFIG off with a bare "".
BLANK_FALLS_THROUGH = ("WAKE_SENDER_REQUIRED",)


def config_dir(environ=None):
    env = os.environ if environ is None else environ
    return os.path.expanduser(env.get("WAKE_CONFIG_DIR") or "~/.config/wake")


def parse_env_file(text):
    """KEY=VALUE lines; blank lines and # comments ignored; one layer of quotes stripped."""
    vals = {}
    for ln in text.splitlines():
        ln = ln.strip()
        if not ln or ln.startswith("#") or "=" not in ln:
            continue
        k, v = ln.split("=", 1)
        k = k.strip()
        if k.startswith("export "):
            k = k[len("export ") :].strip()
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        vals[k] = v
    return vals


def load(environ=None):
    """Resolved settings as a dict, including the derived paths WAKE_CONFIG_DIR, WAKE_KEY_DIR and WAKE_REGISTRY."""
    env = os.environ if environ is None else environ
    cdir = config_dir(env)
    explicit = env.get("WAKE_CONFIG")
    if explicit:
        paths = [os.path.expanduser(explicit)]
    else:
        # WAKE_SYSTEM_CONFIG="" is how a test run, or an account that must not see the site
        # file, switches the system layer off; unset means SYSTEM_CONFIG.
        system = env["WAKE_SYSTEM_CONFIG"] if "WAKE_SYSTEM_CONFIG" in env else SYSTEM_CONFIG
        paths = [p for p in (os.path.expanduser(system), os.path.join(cdir, "config.env")) if p]
    filevals = {}
    for path in paths:
        try:
            # UTF-8 with replacement, never the locale codec: one stray byte in a
            # comment used to end wake-mcp at import with UnicodeDecodeError, before
            # it could answer a single message.
            with open(path, encoding="utf-8", errors="replace") as f:
                filevals.update(parse_env_file(f.read()))
        except OSError:
            continue

    def get(k, default):
        if k in env and not (k in BLANK_FALLS_THROUGH and not env[k].strip()):
            return env[k]
        return filevals.get(k, default)

    cfg = {k: get(k, d) for k, d in DEFAULTS.items()}
    cfg["WAKE_CONFIG_DIR"] = cdir
    cfg["WAKE_KEY_DIR"] = os.path.expanduser(get("WAKE_KEY_DIR", cdir))
    cfg["WAKE_REGISTRY"] = os.path.expanduser(get("WAKE_REGISTRY", os.path.join(cdir, "bots.tsv")))
    cfg["WAKE_STATE_DIR"] = os.path.expanduser(cfg["WAKE_STATE_DIR"]).rstrip("/") or "/"
    cfg["WAKE_HOSTOPS"] = os.path.expanduser(cfg["WAKE_HOSTOPS"])
    cfg["WAKE_API"] = cfg["WAKE_API"].rstrip("/")
    return cfg
