#!/usr/bin/env python3
"""Writes the synthetic sample files in quicklook/Fixtures. Nothing here is real data."""
import json, pathlib, datetime

out = pathlib.Path(__file__).resolve().parent.parent / "Fixtures"
t0 = datetime.datetime(2026, 12, 1, 17, 0, 0, tzinfo=datetime.timezone.utc)

def ts(sec):
    return (t0 + datetime.timedelta(seconds=sec)).strftime("%Y-%m-%dT%H:%M:%S.000Z")

lines = [{"type": "queue-operation", "operation": "enqueue", "timestamp": ts(0), "sessionId": "synthetic-1"}]
sec = 5
failed = {6, 17, 18, 40}
no_result = {55}
for n in range(58):
    cid = f"toolu_synth{n:04d}"
    lines.append({"type": "assistant", "sessionId": "synthetic-1", "isSidechain": False, "timestamp": ts(sec),
                  "message": {"role": "assistant", "content": [
                      {"type": "tool_use", "id": cid, "name": "Bash", "input": {"command": "echo step"}}]}})
    sec += 20 + (n * 37) % 90
    if n not in no_result:
        block = {"type": "tool_result", "tool_use_id": cid, "content": "ok"}
        if n in failed:
            block["is_error"] = True
            block["content"] = "exit code 1"
        lines.append({"type": "user", "sessionId": "synthetic-1", "timestamp": ts(sec),
                      "message": {"role": "user", "content": [block]}})
    sec += 3
lines.append({"type": "assistant", "sessionId": "synthetic-1", "isSidechain": False, "timestamp": ts(sec + 4),
              "message": {"role": "assistant", "content": [
                  {"type": "text", "text": "Done. The sample build passes, and one step still has no recorded result."}]}})

(out / "synthetic-session.jsonl").write_text("\n".join(json.dumps(l, separators=(",", ":")) for l in lines) + "\n")
(out / "not-a-session.jsonl").write_text(
    "\n".join(json.dumps(r, separators=(",", ":")) for r in (
        {"city": "Alpha", "visits": 4}, {"city": "Beta", "visits": 9}, {"city": "Gamma", "visits": 2})) + "\n")
print("wrote fixtures")
