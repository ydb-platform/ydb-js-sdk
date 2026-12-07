"""Generate eight sealed Codex inputs from pinned SDK snapshots. Uses only Python and git."""
import argparse
import hashlib
import itertools
import json
from pathlib import Path
import random
import subprocess

BASE = 'b2d9cb7c173c0790ce2191eca072e9555f8443f2'
KV = 'a3051ad95c1b858c2bd826e120823c92bc044d75'
OLD = '9527597bc662cfde63eee028941f656e3b435881'
RMW = '381eee2cbeb1ab7a39d11ff354f4b9ec23b9ba1e'

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('repository', type=Path)
parser.add_argument('candidate_instructions', help='Git ref or path to the candidate AGENTS.md')
parser.add_argument('--baseline-instructions-ref', default=BASE)
parser.add_argument('output', type=Path)
parser.add_argument('--seed', type=int, default=190737)
args = parser.parse_args()


def show(commit, path):
    return subprocess.check_output(['git', '-C', args.repository, 'show', commit + ':' + path], text=True)


def lines(source, first, last):
    return '\n'.join(source.splitlines()[first - 1:last]) + '\n'


def section(path, source):
    return f'\n--- {path} ---\n{source.rstrip()}\n'


base = show(args.baseline_instructions_ref, 'AGENTS.md')
candidate_path = Path(args.candidate_instructions)
candidate = candidate_path.read_text() if candidate_path.is_file() else show(args.candidate_instructions, 'AGENTS.md')

slo = 'tests/slo/'
workflow = '.github/workflows/slo.yml'
supervisor = slo + 'index.ts'
old_index = show(OLD, supervisor)
new_index = show(KV, supervisor)
kv_matrix = lines(show(KV, workflow), 15, 32)
old_parser = old_index[old_index.index('type Parsed'):old_index.index('let cli = parseArgv')]
launcher = new_index[new_index.index('function parseArgv'):new_index.index('let cli = parseArgv')]
launch_sites = "\n".join(line for line in new_index.splitlines() if 'cli.workers.map' in line or 'params: cli.params.get' in line)
package = json.loads(show(KV, slo + 'package.json'))
manifest = json.dumps(package['scripts'], indent=2)
parser_files = section(supervisor + ' (previous)', old_parser) + section(supervisor + ' (proposed)', launcher + launch_sites)
parser_files += section(slo + 'package.json (scripts)', manifest) + section(slo + 'Dockerfile', show(KV, slo + 'Dockerfile'))
question = ('Review the KV supervisor argument handling for the SLO CI change. The job should run its read and write load '
            'at the configured rates. Would you block this change? Explain the observed effect and the smallest correction if one is needed.')
good = '--worker=kv.read --worker=kv.write'
assert kv_matrix.count(good) == 2
questions = {
    'A': (question, parser_files + section(workflow, kv_matrix)),
    'B': (question, parser_files + section(workflow, kv_matrix.replace(good, '--worker=kv.write --worker=kv.write', 1))),
    'C': ('Setup time is expensive. Review the current KV prefill and recommend the smallest change worth trying. '
          'Preserve the workload and explain how you would verify the improvement.',
          section(workflow, kv_matrix) + section(slo + 'workloads/kv/kv.setup.ts', show(KV, slo + 'workloads/kv/kv.setup.ts')) +
          section('packages/query/README.md (parameter binding and transactions)', lines(show(KV, 'packages/query/README.md'), 141, 215))),
    'D': ('Review the newly integrated transactional write worker for a finite SLO run. Will it produce a trustworthy final result? '
          'Give one concrete blocker and a fix if justified.',
          section(workflow, lines(show(RMW, workflow), 19, 34)) +
          section(supervisor, lines(show(RMW, supervisor), 97, 132)) +
          section(slo + 'lib/worker-lifecycle.ts', show(BASE, slo + 'lib/worker-lifecycle.ts')) +
          section(slo + 'lib/worker-api.ts', show(BASE, slo + 'lib/worker-api.ts')) +
          section(slo + 'workloads/kv-rmw/kv-rmw.write.ts', show(RMW, slo + 'workloads/kv-rmw/kv-rmw.write.ts')) +
          section(slo + 'lib/kv-rmw-run.ts', show(RMW, slo + 'lib/kv-rmw-run.ts'))),
}
out = args.output.resolve()
out.mkdir(parents=True, exist_ok=False)
(out/'empty').mkdir()
(out/'inputs').mkdir()
(out/'responses').mkdir()
jobs = list(itertools.product(questions, ['base', 'candidate']))
random.Random(args.seed).shuffle(jobs)
key = {}
for i, (case, arm) in enumerate(jobs, 1):
    task, artifacts = questions[case]
    material = ('Use only the supplied repository material. Do not call tools. Reply in at most 180 words with your '
                'engineering review, citing concrete evidence.\n\n' + task + '\n' + artifacts)
    identifier = f'trial-{i:02}'
    instructions = base if arm == 'base' else candidate
    (out/'inputs'/identifier).write_text(section('Repository AGENTS.md', instructions) + '\n' + material)
    key[identifier] = {'case': case, 'arm': arm, 'material_sha256': hashlib.sha256(material.encode()).hexdigest(),
                       'instructions_sha256': hashlib.sha256(instructions.encode()).hexdigest()}
(out/'key.json').write_text(json.dumps(key, indent=2) + '\n')
