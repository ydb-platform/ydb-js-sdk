"""Run one prepared input in a fresh Codex process. Pass the input file as the sole argument."""
import os
from pathlib import Path
import subprocess
import sys

source = Path(sys.argv[1]).resolve()
study = source.parent.parent
output = study / 'responses' / source.name
command = [
    'codex', '-a', 'never', 'exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check',
    '--sandbox', 'read-only', '--model', os.environ.get('REVIEW_MODEL', 'gpt-6.2-astra'),
    '-c', 'model_reasoning_effort="medium"',
    '-c', 'agents.enabled=false', '-c', 'skills.include_instructions=false', '-c', 'web_search="disabled"',
    '--disable', 'apps', '--disable', 'plugins', '--disable', 'memories', '--disable', 'shell_tool',
    '--json', '--output-last-message', str(output.with_suffix('.md')), '-',
]
with (source.open('rb') as prompt, output.with_suffix('.jsonl').open('xb') as events,
      output.with_suffix('.log').open('xb') as stderr):
    completed = subprocess.run(command, cwd=study / 'empty', stdin=prompt, stdout=events, stderr=stderr, timeout=180)
print(source.name, completed.returncode, flush=True)
sys.exit(completed.returncode)
