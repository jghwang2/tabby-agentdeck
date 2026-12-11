import json
import sys
from pathlib import Path

# Isolated Python (-I) does not add the script directory to sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from agentdeck_relay import main, relay

try:
    if sys.argv[1:2] == ["--turn-complete"]:
        event = json.loads(sys.argv[2])
        if event.get("type") == "agent-turn-complete" and event.get("thread-id"):
            relay({"hook_event_name": "Stop", "session_id": event["thread-id"],
                   "cwd": event.get("cwd", "")}, {"Agent": "codex"})
    else:
        main(codex=True)
except Exception:
    pass
