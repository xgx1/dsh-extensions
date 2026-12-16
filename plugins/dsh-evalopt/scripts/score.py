"""Single-output scoring adapter for EvalOpt (dsh-evalopt).

Reads one JSON payload from stdin and calls the EvalOpt Evaluator:
  Evaluator.load(spec) -> sheet(task) -> observe(task, sheet, candidate) -> score / critique
Prints one JSON object on stdout. Configuration comes from the EVALOPT_* environment
variables read by evalopt.llm (base URL / API key / model / max concurrency).
"""
import argparse
import json
import sys
from pathlib import Path


def fail(message, code=2):
    print(message, file=sys.stderr)
    raise SystemExit(code)


def read_payload():
    try:
        raw = sys.stdin.read()
    except Exception as exc:
        fail(f'无法读取 stdin payload：{exc}')
    try:
        payload = json.loads(raw)
    except ValueError as exc:
        fail(f'stdin payload 不是合法 JSON：{exc}')
    if not isinstance(payload, dict):
        fail('stdin payload 必须是 JSON 对象')
    return payload


def main():
    ap = argparse.ArgumentParser(description='Score one candidate output with an EvalOpt evaluator spec.')
    ap.add_argument('--repo', required=True, help='EvalOpt repository root (contains the evalopt package)')
    a = ap.parse_args()
    payload = read_payload()

    spec_raw = payload.get('spec')
    if not isinstance(spec_raw, str) or spec_raw.strip() == '':
        fail('spec 必须是非空字符串')
    spec_path = Path(spec_raw).expanduser()
    if not spec_path.is_file():
        fail(f'spec 文件不存在：{spec_path}')

    task = payload.get('task')
    if not isinstance(task, str) or task.strip() == '':
        fail('task 必须是非空字符串')

    candidate = payload.get('candidate')
    if not isinstance(candidate, dict):
        fail('candidate 必须是对象')
    content = candidate.get('content')
    if content is not None and not isinstance(content, str):
        fail('candidate.content 必须是字符串')
    images = candidate.get('images') or []
    if not isinstance(images, list) or any(not isinstance(p, str) or p.strip() == '' for p in images):
        fail('candidate.images 必须是非空字符串数组')
    if (content is None or content.strip() == '') and len(images) == 0:
        fail('candidate 至少要给非空的 content 或 images 之一')
    norm_candidate = {}
    if content is not None:
        norm_candidate['content'] = content
    if images:
        norm_candidate['images'] = images

    task_images = payload.get('task_images') or []
    if not isinstance(task_images, list) or any(not isinstance(p, str) or p.strip() == '' for p in task_images):
        fail('task_images 必须是非空字符串数组')

    cache_raw = payload.get('cache_dir')
    if cache_raw is not None and (not isinstance(cache_raw, str) or cache_raw.strip() == ''):
        fail('cache_dir 必须是非空字符串或 null')
    cache_dir = Path(cache_raw).expanduser() if cache_raw else None

    top = payload.get('top', 5)
    if not isinstance(top, int) or isinstance(top, bool) or top < 1:
        fail('top 必须是正整数')

    repo = Path(a.repo).expanduser().resolve()
    if not (repo / 'evalopt' / 'evaluator.py').is_file():
        fail(f'EvalOpt 仓库不完整：{repo}（缺少 evalopt/evaluator.py；检查 dsh-evalopt 的 config.repo）')
    sys.path.insert(0, str(repo))
    try:
        from evalopt.evaluator import Evaluator
        from evalopt.llm import AuthError
    except Exception as exc:
        fail(f'无法导入 evalopt（repo={repo}）：{type(exc).__name__}: {exc}')

    try:
        ev = Evaluator.load(spec_path)
    except Exception as exc:
        fail(f'evaluator spec 无法加载（{spec_path}）：{type(exc).__name__}: {exc}')

    try:
        sheet = ev.sheet(task, cache_dir, tuple(task_images))
        observations = ev.observe(task, sheet, norm_candidate, cache_dir, tuple(task_images))
        score = float(ev.score(sheet, observations))
        critique = ev.critique(sheet, observations, top)
    except AuthError as exc:
        fail(f'模型端点拒绝了凭据（HTTP 401/403）：{exc}', 3)
    except Exception as exc:
        fail(f'评分失败：{type(exc).__name__}: {exc}', 1)

    result = {
        'score': score,
        'spec_name': ev.spec.get('name'),
        'sheet': sheet,
        'observations': observations,
        'critique': critique,
        'critique_text': Evaluator.critique_text(critique, sheet),
        'report': ev.program.report(),
        'cache_dir': str(cache_dir) if cache_dir else None,
    }
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
