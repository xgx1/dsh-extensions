#!/usr/bin/env bash
# install-skill.sh 端到端自动化测试。
#
# 全部跑在临时沙箱里（HOME / DSH_HOME / 夹具技能树），不读不写真实 ~/.dsh。
# 覆盖：多层级发现、frontmatter 名字解析（BOM/CRLF/引号/缺省）、重名去重优先级、
# 测试/示例噪音跳过、skills.disabled 组与单技能停用 + 停用清扫、skills.project-local
# 项目级外移、幂等、物理路径别名、失效/错向软链重指、--dry-run、--force 备份、
# --list（不要求技能根存在）、--help 完整输出、非法参数/深度、项目扫描深度与 --deep。
#
# 运行：bash tests/install-skill.test.sh
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SRC="$SCRIPT_DIR/../install-skill.sh"
[ -f "$SRC" ] || { echo "找不到被测脚本：$SRC" >&2; exit 2; }

pass=0 fail=0
ok() { pass=$((pass + 1)); printf '  ok   %s\n' "$1"; }
fail() { fail=$((fail + 1)); printf '  FAIL %s\n' "$1"; [ $# -gt 1 ] && printf '       %s\n' "$2"; return 0; }
assert_eq() { if [ "$1" = "$2" ]; then ok "$3"; else fail "$3" "expected [$2] got [$1]"; fi; }
assert_contains() { case "$1" in *"$2"*) ok "$3" ;; *) fail "$3" "missing [$2] in: ${1:0:300}" ;; esac; }
assert_not_contains() { case "$1" in *"$2"*) fail "$3" "unexpected [$2]" ;; *) ok "$3" ;; esac; }
assert_link_to() {
  if [ -L "$1" ] && [ "$(readlink "$1")" = "$2" ]; then ok "$3"; else fail "$3" "link=$1 readlink=$(readlink "$1" 2>/dev/null) want=$2"; fi
}
assert_absent() { if [ ! -e "$1" ] && [ ! -L "$1" ]; then ok "$2"; else fail "$2" "$1 still exists"; fi; }

SB=""
cleanup() { [ -n "$SB" ] && rm -rf "$SB"; }
trap cleanup EXIT

new_sandbox() {
  [ -n "$SB" ] && rm -rf "$SB"
  SB="$(mktemp -d "${TMPDIR:-/tmp}/install-skill-test.XXXXXX")"
  mkdir -p "$SB/ext/skills"
  cp "$SRC" "$SB/ext/install-skill.sh"
  export HOME="$SB/home"
  export DSH_HOME="$SB/dsh"
  export DSH_SKILLS_ROOT="$DSH_HOME/skills"
  unset PSTOOL_SKILLS_ROOT UPDATE_APP_ROOT DSH_SKILLS_PROJECTS_DEPTH
  mkdir -p "$HOME/projects" "$DSH_SKILLS_ROOT"
  PROJ_ROOT="$(cd "$HOME/projects" && pwd -P)"
  EXT="$(cd "$SB/ext" && pwd -P)"
}

run_script() {
  bash "$EXT/install-skill.sh" "$@" > "$SB/out" 2> "$SB/err"
  RC=$?
  OUT="$(cat "$SB/out")"
  ERR="$(cat "$SB/err")"
}

# 写一个最小技能：$1=目录，$2=frontmatter name（省略则只有 description，靠目录名回落）
make_skill() {
  local d="$1" name="${2:-}"
  mkdir -p "$d"
  if [ -n "$name" ]; then
    printf -- '---\nname: %s\ndescription: test fixture\n---\n\n# %s\n' "$name" "$name" > "$d/SKILL.md"
  else
    printf -- '---\ndescription: fixture without name\n---\n\n# plain\n' > "$d/SKILL.md"
  fi
}

# 公共夹具：7 个受管技能（ext 4 + ps-tool 1 + 项目 2）、1 个测试噪音、1 个项目级快照噪音
seed_common() {
  local P="$HOME/projects"
  make_skill "$EXT/skills/grp1/skill-a" "skill-a"
  make_skill "$EXT/skills/grp1/category/skill-b" "custom-b"
  make_skill "$EXT/skills/grp1/plain-dir" ""
  make_skill "$EXT/skills/grp2/.dsh/skills/dup" "dup"
  make_skill "$EXT/skills/grp2/.agents/skills/dup" "dup"
  make_skill "$EXT/skills/grp1/tests/fixtures/fake-skill" "fake-skill"
  make_skill "$P/ps-tool/.dsh/skills/pt-skill" "pt-skill"
  make_skill "$P/projA/.dsh/skills/proj-skill" "proj-skill"
  make_skill "$P/projA/sub/.dsh/skills/sub-skill" "sub-skill"
  make_skill "$P/projA/snapshots/s/.dsh/skills/snap-skill" "snap-skill"
}

echo "== 1. 发现、命名与去重 =="
new_sandbox; seed_common; run_script
assert_eq "$RC" "0" "全新安装退出码 0"
assert_link_to "$DSH_SKILLS_ROOT/skill-a" "$EXT/skills/grp1/skill-a" "frontmatter name 决定链接名"
assert_link_to "$DSH_SKILLS_ROOT/custom-b" "$EXT/skills/grp1/category/skill-b" "嵌套层级按 SKILL.md 递归发现"
assert_link_to "$DSH_SKILLS_ROOT/plain-dir" "$EXT/skills/grp1/plain-dir" "无 name 行回落到目录名"
assert_link_to "$DSH_SKILLS_ROOT/dup" "$EXT/skills/grp2/.dsh/skills/dup" "同名副本优先 .dsh 目录"
assert_link_to "$DSH_SKILLS_ROOT/pt-skill" "$HOME/projects/ps-tool/.dsh/skills/pt-skill" "ps-tool 技能源"
assert_link_to "$DSH_SKILLS_ROOT/proj-skill" "$HOME/projects/projA/.dsh/skills/proj-skill" "项目根 .dsh/skills 技能"
assert_link_to "$DSH_SKILLS_ROOT/sub-skill" "$HOME/projects/projA/sub/.dsh/skills/sub-skill" "嵌套子目录 .dsh/skills 技能"
assert_absent "$DSH_SKILLS_ROOT/fake-skill" "测试/示例目录里的技能不安装"
assert_absent "$DSH_SKILLS_ROOT/snap-skill" "snapshots 里的项目夹具 .dsh 不扫描"
assert_contains "$ERR" "跳过（测试/示例噪音" "噪音跳过有列清单"
assert_contains "$ERR" "跳过（重名" "重名跳过有列清单"
assert_contains "$OUT" "受管技能 7 个" "受管技能总数（4 ext + 1 ps-tool + 2 项目）"
assert_contains "$OUT" "完成：新建 7，重指 0，拒绝 0，停用清扫 0，项目级外移 0。" "摘要计数正确"

echo "== 2. frontmatter 边界（BOM / CRLF / 引号 / 空值） =="
new_sandbox
mkdir -p "$EXT/skills/grpX/bom-dir" "$EXT/skills/grpX/crlf-dir" "$EXT/skills/grpX/sq-dir" "$EXT/skills/grpX/noname-dir"
printf '\xef\xbb\xbf---\nname: bom-name\n---\n' > "$EXT/skills/grpX/bom-dir/SKILL.md"
printf -- '---\r\nname: "quoted-name" \r\n---\r\n' > "$EXT/skills/grpX/crlf-dir/SKILL.md"
printf -- '---\nname: \x27sq-name\x27\n---\n' > "$EXT/skills/grpX/sq-dir/SKILL.md"
printf -- '---\nname:\n---\n' > "$EXT/skills/grpX/noname-dir/SKILL.md"
run_script
assert_eq "$RC" "0" "边界夹具退出码 0"
assert_link_to "$DSH_SKILLS_ROOT/bom-name" "$EXT/skills/grpX/bom-dir" "UTF-8 BOM 不破坏 frontmatter 解析"
assert_link_to "$DSH_SKILLS_ROOT/quoted-name" "$EXT/skills/grpX/crlf-dir" "CRLF + 双引号 name 解析"
assert_link_to "$DSH_SKILLS_ROOT/sq-name" "$EXT/skills/grpX/sq-dir" "单引号 name 解析"
assert_link_to "$DSH_SKILLS_ROOT/noname-dir" "$EXT/skills/grpX/noname-dir" "name 为空回落到目录名"

echo "== 3. skills.disabled：组停用、单技能停用、停用清扫 =="
new_sandbox; seed_common
printf '# 注释行\ngrp1 # 整组停用（行内注释）\nskill:dup\nskill:pt-skill\n' > "$EXT/skills.disabled"
ln -s "$EXT/skills/grp1/skill-a" "$DSH_SKILLS_ROOT/stale-a"
ln -s "/nowhere/disabled-source" "$DSH_SKILLS_ROOT/dup"
mkdir -p "$DSH_SKILLS_ROOT/pt-skill"; touch "$DSH_SKILLS_ROOT/pt-skill/keep.txt"
run_script
assert_eq "$RC" "0" "停用夹具退出码 0"
assert_absent "$DSH_SKILLS_ROOT/skill-a" "停用组的技能不安装"
assert_absent "$DSH_SKILLS_ROOT/custom-b" "停用组的嵌套技能不安装"
assert_absent "$DSH_SKILLS_ROOT/stale-a" "指往停用组的旧链接被清扫"
assert_absent "$DSH_SKILLS_ROOT/dup" "skill:<名> 停用的技能旧链接被清扫"
assert_eq "$(readlink "$DSH_SKILLS_ROOT/proj-skill")" "$HOME/projects/projA/.dsh/skills/proj-skill" "未停用的项目技能照常安装"
if [ -d "$DSH_SKILLS_ROOT/pt-skill" ] && [ ! -L "$DSH_SKILLS_ROOT/pt-skill" ]; then ok "停用技能同名真实目录不动"; else fail "停用技能同名真实目录不动" "pt-skill dir removed"; fi
assert_contains "$ERR" "跳过（skills.disabled 停用分组" "停用分组清单输出"
assert_contains "$ERR" "跳过（skills.disabled 停用技能" "停用技能清单输出"
assert_contains "$ERR" "跳过停用（pt-skill 是真实目录，不动）" "真实目录跳过提示"
assert_contains "$OUT" "停用清扫  stale-a" "停用组链接清扫日志"
assert_contains "$OUT" "完成：新建 2，重指 0，拒绝 0，停用清扫 2，项目级外移 0。" "停用摘要计数"

echo "== 4. skills.project-local：不 hoist 且清理已有全局链接 =="
new_sandbox
make_skill "$EXT/skills/grp1/skill-a" "skill-a"
make_skill "$HOME/projects/projA/.dsh/skills/proj-skill" "proj-skill"
make_skill "$HOME/projects/projA/sub/.dsh/skills/sub-skill" "sub-skill"
printf '# 项目级\nprojA # 行内注释\n' > "$EXT/skills.project-local"
ln -s "$HOME/projects/projA/.dsh/skills/proj-skill" "$DSH_SKILLS_ROOT/proj-skill"
ln -s "$EXT/skills/grp1/skill-a" "$DSH_SKILLS_ROOT/sub-skill"
run_script
assert_eq "$RC" "0" "项目级夹具退出码 0"
assert_absent "$DSH_SKILLS_ROOT/proj-skill" "项目级技能旧全局链接被移除（项目级外移）"
assert_link_to "$DSH_SKILLS_ROOT/sub-skill" "$EXT/skills/grp1/skill-a" "同名但来源不同的链接不被误删"
assert_link_to "$DSH_SKILLS_ROOT/skill-a" "$EXT/skills/grp1/skill-a" "扩展仓技能照常安装"
assert_contains "$ERR" "项目级装载" "项目级装载提示"
assert_contains "$OUT" "完成：新建 1，重指 0，拒绝 0，停用清扫 0，项目级外移 1。" "项目级摘要计数"

echo "== 5. 幂等、物理路径别名与软链重指 =="
new_sandbox; seed_common; run_script
assert_eq "$RC" "0" "首轮安装成功"
run_script
assert_eq "$RC" "0" "二次运行退出码 0"
assert_contains "$OUT" "完成：新建 0，重指 0，拒绝 0，停用清扫 0，项目级外移 0。" "二次运行无改动（幂等）"
ln -s "$EXT" "$SB/alias-ext"
ln -sfn "$SB/alias-ext/skills/grp1/skill-a" "$DSH_SKILLS_ROOT/skill-a"
run_script
assert_contains "$OUT" "完成：新建 0，重指 0，拒绝 0，停用清扫 0，项目级外移 0。" "指向别名路径的链接按物理路径视为已就位"
assert_eq "$(readlink "$DSH_SKILLS_ROOT/skill-a")" "$SB/alias-ext/skills/grp1/skill-a" "别名链接未被无谓改写"
ln -sfn "$EXT/skills/grp1/plain-dir" "$DSH_SKILLS_ROOT/skill-a"
ln -sfn "/nonexistent/old-skill" "$DSH_SKILLS_ROOT/custom-b"
run_script
assert_eq "$RC" "0" "重指夹具退出码 0"
assert_contains "$OUT" "完成：新建 0，重指 2，拒绝 0，停用清扫 0，项目级外移 0。" "错向/失效软链被重指计数 2"
assert_link_to "$DSH_SKILLS_ROOT/skill-a" "$EXT/skills/grp1/skill-a" "错向链接改回正确源"
assert_link_to "$DSH_SKILLS_ROOT/custom-b" "$EXT/skills/grp1/category/skill-b" "失效链接改到正确源"
assert_contains "$OUT" "重指" "重指有日志"

echo "== 6. --dry-run 不改动文件系统 =="
new_sandbox; seed_common; run_script --dry-run
assert_eq "$RC" "0" "dry-run 退出码 0"
assert_eq "$(ls -A "$DSH_SKILLS_ROOT" | wc -l | tr -d ' ')" "0" "dry-run 未创建任何链接"
assert_contains "$OUT" "[dry-run] ln -sfn" "dry-run 打印将执行的动作"
assert_contains "$OUT" "（dry-run，未做任何改动）" "dry-run 结束提示"
assert_contains "$OUT" "完成：新建 7，重指 0，拒绝 0，停用清扫 0，项目级外移 0。" "dry-run 计数与实际计划一致"

echo "== 7. --force 覆盖真实目录并先备份 =="
new_sandbox
make_skill "$EXT/skills/grp1/skill-a" "skill-a"
mkdir -p "$DSH_SKILLS_ROOT/skill-a"; echo old > "$DSH_SKILLS_ROOT/skill-a/old.txt"
run_script
assert_eq "$RC" "1" "无 --force 覆盖真实目录退出码 1"
assert_contains "$ERR" "拒绝      skill-a" "拒绝覆盖真实目录"
if [ -d "$DSH_SKILLS_ROOT/skill-a" ] && [ ! -L "$DSH_SKILLS_ROOT/skill-a" ]; then ok "无 --force 时原目录保留"; else fail "无 --force 时原目录保留" "target changed"; fi
run_script --force
assert_eq "$RC" "0" "--force 成功退出码 0"
assert_link_to "$DSH_SKILLS_ROOT/skill-a" "$EXT/skills/grp1/skill-a" "--force 后用软链替换真实目录"
backups="$(ls -1 "$DSH_HOME/skill-backups" 2>/dev/null | grep '^skill-a-' || true)"
if [ -n "$backups" ] && [ "$(cat "$DSH_HOME/skill-backups/$backups/old.txt" 2>/dev/null)" = "old" ]; then ok "原目录备份到 skill-backups 且内容保留"; else fail "原目录备份到 skill-backups 且内容保留" "backups=[$backups]"; fi

echo "== 8. --help / --list / 参数校验 =="
new_sandbox
make_skill "$EXT/skills/grp1/skill-a" "skill-a"
run_script --help
assert_eq "$RC" "0" "--help 退出码 0"
assert_contains "$OUT" "用法：" "--help 含用法段"
assert_contains "$OUT" "--dry-run" "--help 含 --dry-run"
assert_contains "$OUT" "--force" "--help 含 --force"
assert_contains "$OUT" "--list" "--help 含 --list"
assert_contains "$OUT" "--deep" "--help 含 --deep"
assert_contains "$OUT" "DSH_SKILLS_PROJECTS_DEPTH" "--help 含深度变量"
assert_not_contains "$OUT" "set -euo pipefail" "--help 不打印脚本正文"
run_script --bogus
assert_eq "$RC" "2" "未知参数退出码 2"
assert_contains "$ERR" "未知参数：--bogus" "未知参数有报错"
DSH_SKILLS_PROJECTS_DEPTH=abc bash "$EXT/install-skill.sh" --list > "$SB/out" 2> "$SB/err"; RC=$?; OUT="$(cat "$SB/out")"; ERR="$(cat "$SB/err")"
assert_eq "$RC" "2" "非法深度环境变量退出码 2"
assert_contains "$ERR" "DSH_SKILLS_PROJECTS_DEPTH 必须是" "非法深度有报错"
rm -rf "$DSH_SKILLS_ROOT"
run_script --list
assert_eq "$RC" "0" "--list 不要求技能根存在"
assert_contains "$OUT" "受管技能 1 个" "--list 输出清单"
assert_contains "$OUT" "skill-a" "--list 含技能名"
assert_absent "$DSH_SKILLS_ROOT" "--list 不创建技能根"
run_script
assert_eq "$RC" "1" "技能根缺失时安装退出码 1"
assert_contains "$ERR" "技能根不存在" "技能根缺失有报错"

echo "== 9. 项目扫描深度：默认上限 5 层、--deep 与深度环境变量 =="
new_sandbox
make_skill "$EXT/skills/grp1/skill-a" "skill-a"
make_skill "$HOME/projects/p1/.dsh/skills/d2-skill" "d2-skill"
make_skill "$HOME/projects/p1/a/b/c/.dsh/skills/d5-skill" "d5-skill"
make_skill "$HOME/projects/p1/a/b/c/d/.dsh/skills/d6-skill" "d6-skill"
run_script
assert_eq "$RC" "0" "深度夹具退出码 0"
assert_link_to "$DSH_SKILLS_ROOT/d2-skill" "$HOME/projects/p1/.dsh/skills/d2-skill" "默认扫描到 2 层 .dsh"
assert_link_to "$DSH_SKILLS_ROOT/d5-skill" "$HOME/projects/p1/a/b/c/.dsh/skills/d5-skill" "默认扫描到 5 层 .dsh"
assert_absent "$DSH_SKILLS_ROOT/d6-skill" "默认不扫描超过 5 层的 .dsh（不是全树遍历）"
assert_contains "$ERR" "项目技能扫描" "打印项目技能扫描范围/深度提示"
run_script --deep
assert_eq "$RC" "0" "--deep 退出码 0"
assert_link_to "$DSH_SKILLS_ROOT/d6-skill" "$HOME/projects/p1/a/b/c/d/.dsh/skills/d6-skill" "--deep 不限深度能找到第 6 层"
DSH_SKILLS_PROJECTS_DEPTH=2 bash "$EXT/install-skill.sh" --dry-run > "$SB/out" 2> "$SB/err"; RC=$?; OUT="$(cat "$SB/out")"; ERR="$(cat "$SB/err")"
assert_eq "$RC" "0" "深度环境变量=2 退出码 0"
assert_contains "$OUT" "受管技能 2 个" "深度=2 时只含 skill-a + d2-skill"
assert_not_contains "$OUT" "d5-skill" "深度=2 排除第 5 层"

echo "== 10. ps-tool 列入 skills.project-local 不再硬提升到全局 =="
new_sandbox; seed_common
run_script
assert_link_to "$DSH_SKILLS_ROOT/pt-skill" "$HOME/projects/ps-tool/.dsh/skills/pt-skill" "未列入 project-local 时 ps-tool 技能正常安装"
printf "ps-tool\n" > "$EXT/skills.project-local"
run_script
assert_eq "$RC" "0" "ps-tool 列入 project-local 后退出码 0"
assert_absent "$DSH_SKILLS_ROOT/pt-skill" "ps-tool 列入 project-local 后不再 hoist 且清扫旧全局软链"
assert_contains "$OUT" "项目级外移 1" "ps-tool 旧全局软链被计入项目级外移"

echo "== 11. 空场景与无技能源 =="
new_sandbox; rm -rf "$HOME/projects"
rmdir "$EXT/skills"
run_script
assert_eq "$RC" "0" "没有任何技能源时退出码 0"
assert_contains "$OUT" "没有找到任何技能源" "无技能源有明确提示"

echo
echo "install-skill 测试：通过 ${pass}，失败 ${fail}"
[ "$fail" -eq 0 ]
