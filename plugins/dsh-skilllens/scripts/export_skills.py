#!/usr/bin/env python3
"""把 SkillLens 的 skill_set.json 导出成 DSH / Agent Skills 目录结构。

每个技能写到 <out_dir>/<name>/SKILL.md（YAML frontmatter 的 name/description + 正文 body），
references[] 写到 <out_dir>/<name>/references/<filename>，
scripts[] 写到 <out_dir>/<name>/scripts/<filename>。

只落盘，不改 ~/.dsh/skills 或 profile，不自动启用。stdout 只打印一个 JSON 摘要。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

SKILL_NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")


class ExportError(Exception):
    """可读的导出错误，main 打印到 stderr 并以退出码 1 结束。"""


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="export_skills.py",
        description=(
            "Export a SkillLens skill_set.json into DSH/Agent Skills directories "
            "(<out>/<name>/SKILL.md + references/ + scripts/)."
        ),
    )
    parser.add_argument("--skill-set", required=True, help="Path to skill_set.json")
    parser.add_argument("--out-dir", required=True, help="Output directory for exported skill directories")
    return parser.parse_args(argv)


def _validate_filename(filename: object, where: str) -> Path:
    if not isinstance(filename, str) or filename.strip() == "":
        raise ExportError(f"{where}.filename 必须是非空字符串")
    if "\x00" in filename or "\\" in filename or filename.startswith("/") or re.match(r"^[A-Za-z]:", filename):
        raise ExportError(f"{where}.filename 不合法（不允许绝对路径/反斜杠）：{filename!r}")
    parts = filename.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ExportError(f"{where}.filename 不合法（不允许空段、. 或 ..）：{filename!r}")
    return Path(*parts)


def _parse_files(raw: object, skill_name: str, kind: str) -> list[tuple[Path, str]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ExportError(f"skill {skill_name}: {kind} 必须是数组")
    seen: set[str] = set()
    files: list[tuple[Path, str]] = []
    for index, item in enumerate(raw):
        where = f"skill {skill_name}: {kind}[{index}]"
        if not isinstance(item, dict):
            raise ExportError(f"{where} 必须是对象 {{filename, content}}")
        rel = _validate_filename(item.get("filename"), where)
        key = rel.as_posix()
        if key in seen:
            raise ExportError(f"{where}.filename 重复：{key}")
        seen.add(key)
        content = item.get("content", "")
        if not isinstance(content, str):
            raise ExportError(f"{where}.content 必须是字符串")
        files.append((rel, content))
    return files


def _validate_skill(raw: object, index: int) -> dict:
    if not isinstance(raw, dict):
        raise ExportError(f"skills[{index}] 必须是对象")
    name = raw.get("name")
    if not isinstance(name, str) or len(name) > 64 or SKILL_NAME_RE.match(name) is None:
        raise ExportError(
            f"skills[{index}].name 不合法：{name!r}（要求小写字母/数字/连字符，≤64 字符）"
        )
    description = raw.get("description")
    if not isinstance(description, str) or description.strip() == "":
        raise ExportError(f"skill {name}: description 必须是非空字符串")
    if len(description) > 1024:
        raise ExportError(f"skill {name}: description 超过 1024 字符上限（{len(description)}）")
    body = raw.get("body", "")
    if not isinstance(body, str):
        raise ExportError(f"skill {name}: body 必须是字符串")
    references = _parse_files(raw.get("references", []), name, "references")
    scripts = _parse_files(raw.get("scripts", []), name, "scripts")
    return {
        "name": name,
        "description": description,
        "body": body,
        "references": references,
        "scripts": scripts,
    }


def _render_skill_md(skill: dict) -> str:
    # JSON 字符串是合法的 YAML 双引号标量，换行/引号/反斜杠都会安全转义。
    description = json.dumps(skill["description"], ensure_ascii=False)
    lines = ["---", f"name: {skill['name']}", f"description: {description}", "---", ""]
    body = skill["body"].strip()
    if body:
        lines.append(body)
    return "\n".join(lines) + "\n"


def _ensure_inside(target: Path, dest: Path, label: str) -> None:
    resolved_target = target.resolve()
    resolved_dest = dest.resolve()
    if resolved_dest != resolved_target and resolved_target not in resolved_dest.parents:
        raise ExportError(f"{label} 解析后越出技能目录：{dest} -> {resolved_dest}")


def export_skills(skill_set_path: Path, out_dir: Path) -> dict:
    if not skill_set_path.is_file():
        raise ExportError(f"skill_set 文件不存在：{skill_set_path}")
    try:
        data = json.loads(skill_set_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ExportError(f"skill_set.json 不是合法 JSON：{exc}") from exc
    except OSError as exc:
        raise ExportError(f"读取 skill_set.json 失败：{exc}") from exc

    if not isinstance(data, dict):
        raise ExportError("skill_set.json 顶层必须是对象")
    raw_skills = data.get("skills")
    if not isinstance(raw_skills, list) or len(raw_skills) == 0:
        raise ExportError("skill_set.json 的 skills 缺失或为空")

    skills = [_validate_skill(raw, index) for index, raw in enumerate(raw_skills)]
    seen_names: set[str] = set()
    for skill in skills:
        if skill["name"] in seen_names:
            raise ExportError(f"skills 里出现重复的技能名：{skill['name']}")
        seen_names.add(skill["name"])

    out_root = out_dir.resolve()
    out_root.mkdir(parents=True, exist_ok=True)

    results = []
    for skill in skills:
        target = out_root / skill["name"]
        if target.is_symlink():
            raise ExportError(f"目标技能目录是软链接，拒绝写入：{target}")
        if target.exists() and not target.is_dir():
            raise ExportError(f"目标路径存在但不是目录：{target}")
        overwritten = target.exists()
        target.mkdir(parents=True, exist_ok=True)
        target_resolved = target.resolve()

        skill_md = target / "SKILL.md"
        if skill_md.is_symlink():
            raise ExportError(f"目标 SKILL.md 是软链接，拒绝覆盖：{skill_md}")
        _ensure_inside(target, skill_md, "SKILL.md")
        skill_md.write_text(_render_skill_md(skill), encoding="utf-8")

        written: dict[str, list[str]] = {"references": [], "scripts": []}
        for kind in ("references", "scripts"):
            for rel, content in skill[kind]:
                dest = target / kind / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                if dest.is_symlink():
                    raise ExportError(f"目标文件是软链接，拒绝写入：{dest}")
                _ensure_inside(target, dest, f"{kind}/{rel.as_posix()}")
                dest.write_text(content, encoding="utf-8")
                written[kind].append(str(dest.resolve()))

        results.append(
            {
                "name": skill["name"],
                "dir": str(target_resolved),
                "skillMd": str(skill_md.resolve()),
                "references": written["references"],
                "scripts": written["scripts"],
                "overwritten": overwritten,
            }
        )

    return {
        "outDir": str(out_root),
        "skillSet": str(skill_set_path.resolve()),
        "skills": results,
    }


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        summary = export_skills(Path(args.skill_set), Path(args.out_dir))
    except ExportError as exc:
        print(f"export_skills.py: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
