import json
import os
import subprocess
from pathlib import Path


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


duration = int(os.environ["DURATION"])
if not 1200 <= duration <= 14400:
    raise SystemExit("Duration must be 1200–14400 seconds")

runtimes = {
    "node22": "node:22.23.5-bookworm",
    "node24": "node:24.22.3-bookworm",
    "node26": "node:26.14.0-bookworm",
    "bun": "oven/bun:1.4.3",
}
runtime = os.environ["RUNTIME"]
if runtime != "all" and runtime not in runtimes:
    raise SystemExit("Unknown runtime")

line = os.environ["LINE"]
if line not in ("current", "both", "v6", "main"):
    raise SystemExit("Unknown SDK line")

matrix = []
for name in (("v6", "main") if line == "both" else (line,)):
    ref = os.environ["GITHUB_SHA"] if name == "current" else f"refs/remotes/origin/{name}"
    sha = git("rev-parse", "--verify", ref + "^{commit}")
    if not git(
        "ls-tree", "--name-only", sha, "--",
        "tests/slo/workloads/topic-nightly/topic-nightly.ts",
        "tests/slo/lib/topic-stability.ts",
    ):
        reason = f"{name} at {sha} does not contain the nightly Topic workload."
        if os.environ["GITHUB_EVENT_NAME"] != "schedule":
            raise SystemExit(reason)
        with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as summary:
            print(reason, file=summary)
        continue
    for target, image in runtimes.items():
        if runtime in ("all", target):
            matrix.append({"line": name, "sha": sha, "name": target, "image": image})

if not matrix:
    raise SystemExit("No selected SDK line contains the nightly Topic workload")

with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
    print(f"duration={duration}", file=output)
    print("matrix=" + json.dumps({"include": matrix}), file=output)
