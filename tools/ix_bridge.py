"""Talk to the local IX Bridge daemon without hand-quoting JSON.

IX Bridge is the local daemon (``127.0.0.1:18086``) plus a browser extension
that drives the operator's own logged-in Chrome. This module is a thin,
read-only client for it: it reads the daemon token from the standard local
path (or an env override), posts one command, and prints the JSON response.

The token is never printed, logged, or accepted on the command line - pass it
through ``IX_BRIDGE_TOKEN`` or let the file lookup find it. Nothing here
places a wager: the bridge sends the action it is told to send, and every
observed response is treated as data, not as permission.

Usage
-----
    py -3.13 tools/ix_bridge.py status
    py -3.13 tools/ix_bridge.py tabs
    py -3.13 tools/ix_bridge.py net --path plinko
    py -3.13 tools/ix_bridge.py exec --code "return document.title"
    py -3.13 tools/ix_bridge.py cmd snapshot --args '{"interactiveOnly": false}'
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_URL = "http://127.0.0.1:18086"
DEFAULT_LANE = "agent-a"
DEFAULT_SESSION = "duel-plinko"


class BridgeError(RuntimeError):
    """The daemon could not be reached, or refused the request."""


def token_path() -> Path:
    override = os.environ.get("IX_BRIDGE_TOKEN_FILE")
    if override:
        return Path(override)
    local = os.environ.get("LOCALAPPDATA")
    if local:
        return Path(local) / "IX-Bridge" / "bridge-token"
    return Path.home() / ".local" / "state" / "ix-bridge" / "bridge-token"


def load_token() -> str:
    token = os.environ.get("IX_BRIDGE_TOKEN", "").strip()
    if token:
        return token
    path = token_path()
    try:
        token = path.read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise BridgeError(
            f"no bridge token: set IX_BRIDGE_TOKEN or place it at {path} ({exc})"
        ) from None
    if not token:
        raise BridgeError(f"bridge token file is empty: {path}")
    return token


def _request(path: str, *, body: dict | None = None, timeout: float = 30.0) -> dict:
    url = f"{os.environ.get('IX_BRIDGE_URL', DEFAULT_URL).rstrip('/')}{path}"
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(url, data=data, method="POST" if body is not None else "GET")
    request.add_header("Authorization", f"Bearer {load_token()}")
    if body is not None:
        request.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise BridgeError(f"HTTP {exc.code} from {path}: {detail}") from None
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        raise BridgeError(f"{path} failed: {exc}") from None


def status() -> dict:
    return _request("/ix-bridge/status")


def command(action: str, args: dict | None = None, *, lane: str = DEFAULT_LANE, session: str | None = DEFAULT_SESSION, tab_group: str | None = None) -> dict:
    body: dict = {"lane": lane, "action": action, "args": args or {}}
    if session:
        body["session"] = session
    if tab_group:
        body["tabGroup"] = tab_group
    return _request("/ix-bridge/command", body=body)


def main(argv: list[str] | None = None) -> int:
    # Page text carries emoji and non-Latin scripts; a cp1252 console would
    # raise mid-print and lose the whole response.
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, OSError):
        pass
    parser = argparse.ArgumentParser(description="One read-only IX Bridge request. Never bets.")
    parser.add_argument("--lane", default=DEFAULT_LANE, help=f"agent route (default {DEFAULT_LANE})")
    parser.add_argument("--session", default=DEFAULT_SESSION, help="tab session name")
    parser.add_argument("--tab-group", default=None, help="exact Chrome tab group title to operate in")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("status", help="daemon state, lanes, and extension connectivity")
    sub.add_parser("guide", help="daemon command guide")
    sub.add_parser("tabs", help="list tabs on the lane")

    p = sub.add_parser("cmd", help="send an arbitrary action")
    p.add_argument("action")
    p.add_argument("--args", default="{}", help="JSON object of action arguments")

    p = sub.add_parser("net", help="network list, optionally filtered by path or host")
    p.add_argument("--path", default=None)
    p.add_argument("--host", default=None)
    p.add_argument("--method", default=None)
    p.add_argument("--filter", default=None)

    p = sub.add_parser("exec", help="run JS in the page and return its value")
    p.add_argument("--code", required=True)
    p.add_argument("--selector", default=None, help="optional element selector as the execution root")

    args = parser.parse_args(argv)
    try:
        if args.cmd == "status":
            out = status()
        elif args.cmd == "guide":
            out = _request("/ix-bridge/guide")
        elif args.cmd == "tabs":
            out = command("list_tabs", {})
        elif args.cmd == "net":
            net_args: dict = {"cmd": "list"}
            for key in ("path", "host", "method", "filter"):
                value = getattr(args, key)
                if value:
                    net_args[key] = value
            out = command("network", net_args)
        elif args.cmd == "exec":
            exec_args: dict = {"code": args.code, "mode": "script"}
            if args.selector:
                exec_args["selector"] = args.selector
            out = command("browser_execute", exec_args)
        else:
            try:
                action_args = json.loads(args.args)
            except json.JSONDecodeError as exc:
                print(f"error: --args is not JSON: {exc}", file=sys.stderr)
                return 2
            out = command(args.action, action_args)
    except BridgeError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(out, indent=1, sort_keys=True, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
