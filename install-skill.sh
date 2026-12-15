#!/usr/bin/env bash
#
# install-skill.sh —— 把「受管技能源」软链进运行时技能目录 ~/.dsh/skills/
#
# 技能源（三处，全部是权威来源，运行时只放软链）：
#   1. <dsh-extensions>/skills/<分组>/**/SKILL.md   ← 按上游仓库分组；技能目录 = 含 SKILL.md 的目录
#      （上游把技能放在不同层级：skills/<名>/、skills/<分类>/<名>/、.agents/skills/<名>/、
#        plugins/<插件>/skills/<名>/……所以按 SKILL.md 递归发现，而不是写死两级）
#   2. <ps-tool>/.dsh/skills/<技能>/              ← 项目程序仓自带的技能（update-all 等）
#      没有 ps-tool（非 Linux 生产机）时回落到 <jobs>/update-app/skills/<技能>/
#   3. ~/projects/<项目>/.dsh/skills/<技能>/      ← 项目专用技能（各项目自己的仓）
#
# 目标：
#   ~/.dsh/skills/<技能>  ->  <源目录>   （符号链接）
#
# 设计取舍：
#   - 只管理上述三处里出现的技能。~/.dsh/skills/ 下其余条目一律不碰。
#   - 例外：skills.disabled 列出的分组不安装；运行时中指向这些分组源目录的软链会被清除
#     （源仓内容不动，恢复只需删掉该分组名再跑本脚本）。2026-12-16 加入。
#   - 用软链而非副本：消灭「运行时副本与源漂移」。曾经运行时的 dsh-extension-dev
#     还是旧的、在教一个已被删除的仓库。
#   - 幂等：重复运行无副作用。
#   - 覆盖真实目录需要显式 --force，且先把原目录移到 ~/.dsh/skill-backups/（放在技能根
#     之外，避免被技能发现逻辑当成一个技能扫到）。
#
# 用法：
#   ./install-skill.sh             # 安装/更新软链
#   ./install-skill.sh --dry-run   # 只看会做什么，不改动
#   ./install-skill.sh --force     # 允许覆盖已存在的真实目录（先备份）
#   ./install-skill.sh --list      # 列出受管技能及其来源，不安装
#   DSH_HOME=~/.dsh-dev ./install-skill.sh       # 安装到 dev home
#   DSH_SKILLS_ROOT=/tmp/skills ./install-skill.sh  # 写到指定暂存目录
#
# Windows（Git Bash）：
#   MSYS=winsymlinks:nativestrict "C:\Program Files\Git\bin\bash.exe" -lc \
#     'cd "$HOME/projects/MyAI/dsh-extensions" && ./install-skill.sh --force'
#   ⚠️ 必须带 MSYS=winsymlinks:nativestrict：否则 MSYS 的 `ln -s` **静默复制**而不是建符号链接，
#      运行时目录又会塞满副本（2026-10-15 实测：255 个技能全是副本）。建链接需要管理员
#      或开发者模式。WSL 的 bash 不要用（$HOME 与 /mnt/c 语义不同，会创建 WSL 侧链接）。
#   ⚠️ 覆盖真实目录是 `mv` 到 ~/.dsh/skill-backups/ 后再建链接：备份与运行时同卷，是改名不是拷贝。
#
set -euo pipefail

DSH_EXT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 停用清单（skills.disabled）：每行一条，# 开头为注释。
#   - 纯名字（不含 /）= skills/ 下的组目录名 → 整组不安装；
#   - skill:<技能名> = 按 frontmatter name 停用单个技能（用于按使用数据裁剪大库）。
#   两种都会清扫运行时指向停用源的软链；源仓内容不动。
DISABLED_FILE="${DSH_EXT}/skills.disabled"
declare -a disabled_groups=()
declare -a disabled_skill_names=()
if [ -f "$DISABLED_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="$(printf '%s' "$line" | tr -d '[:space:]')"
    [ -n "$line" ] || continue
    case "$line" in
      skill:*) disabled_skill_names+=("${line#skill:}") ;;
      *) disabled_groups+=("$line") ;;
    esac
  done < "$DISABLED_FILE"
fi
is_disabled_group() {
  local g
  for g in "${disabled_groups[@]}"; do
    if [ "$g" = "$1" ]; then return 0; fi
  done
  return 1
}
is_disabled_skill_name() {
  local n
  [ "${#disabled_skill_names[@]}" -gt 0 ] || return 1
  for n in "${disabled_skill_names[@]}"; do
    if [ "$n" = "$1" ]; then return 0; fi
  done
  return 1
}
# 项目级装载清单（skills.project-local）：每行一个 ~/projects 下的项目目录名。
# 列入项目的 <项目>/.dsh/skills/<技能> 不再 hoist 到 ~/.dsh/skills，改由 DSH 原生的
# 「项目根 .dsh/skills 发现」在该项目（含子目录）会话里装载；同时清扫已有全局软链。
PROJECT_LOCAL_FILE="${DSH_EXT}/skills.project-local"
declare -a project_local=()
if [ -f "$PROJECT_LOCAL_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="$(printf '%s' "$line" | tr -d '[:space:]')"
    [ -n "$line" ] || continue
    project_local+=("$line")
  done < "$PROJECT_LOCAL_FILE"
fi
is_project_local_dir() {  # $1 = 技能目录；看它是否落在清单项目之下
  local rel proj p
  [ "${#project_local[@]}" -gt 0 ] || return 1
  case "$1" in
    "$PROJECTS_ROOT"/*) rel="${1#"$PROJECTS_ROOT"/}" ;;
    *) return 1 ;;
  esac
  proj="${rel%%/*}"
  for p in "${project_local[@]}"; do
    if [ "$p" = "$proj" ]; then return 0; fi
  done
  return 1
}
DSH_HOME="${DSH_HOME:-${HOME}/.dsh}"
SKILLS_ROOT="${DSH_SKILLS_ROOT:-${DSH_HOME}/skills}"
BACKUP_ROOT="${DSH_HOME}/skill-backups"
# PROJECTS_ROOT 必须是**物理路径**：Windows 上 ~/projects 是指向 ~/Project 的 junction，
# MSYS 的 find 把 junction 当成符号链接、默认不跟随，于是源 3「项目专用技能」
# 会一个都扫不到——脚本看着跑成功，项目技能却仍是运行时里的旧副本（静默漂移）。
# pwd -P 解掉 junction；Linux 上等价于原路径，无副作用。
PROJECTS_ROOT="$(cd "${HOME}/projects" 2>/dev/null && pwd -P || echo "${HOME}/projects")"
# ps-tool 技能源：按候选顺序取第一个真实存在的目录（2026-12-15 修）——写死 /mnt/Storage/projects/ps-tool
# 后，本机 ps-tool 仍实际位于 ~/projects，那 5 个技能（anime-* 与 update-all）在运行时里全成了失效软链。
PSTOOL=""
for c in "${PSTOOL_SKILLS_ROOT:-}" "${PROJECTS_ROOT}/ps-tool/.dsh/skills" "/mnt/Storage/projects/ps-tool/.dsh/skills"; do
  if [ -n "$c" ] && [ -d "$c" ]; then PSTOOL="$c"; break; fi
done
[ -n "$PSTOOL" ] || PSTOOL="${PROJECTS_ROOT}/ps-tool/.dsh/skills"
# 源 2 的回落：update-all 的 CLI+技能 2026-11-17 才并进 ps-tool（只在 Linux 生产机上），
# Windows 机上仍是独立仓 update-app。缺 ps-tool 时用它的 skills/ —— 不写死这个回落，
# Windows 上就永远没有 /update-all（见 INSTALL §9）。
UPDATE_APP="${UPDATE_APP_ROOT:-${PROJECTS_ROOT}/update-app}"

dry_run=0 force=0 list_only=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    --force)   force=1 ;;
    --list)    list_only=1 ;;
    -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$arg（试用 --help）" >&2; exit 2 ;;
  esac
done

run() { if [ "$dry_run" -eq 1 ]; then echo "  [dry-run] $*"; else "$@"; fi; }

[ -d "$SKILLS_ROOT" ] || { echo "技能根不存在：$SKILLS_ROOT" >&2; exit 1; }

declare -a names=() paths=()
declare -a disabled_skill_skipped=()
declare -a local_skipped=()

add_skill() {  # $1 = 技能目录；名字优先取 frontmatter 的 name:，否则用目录名
  local dir="${1%/}" name
  [ -d "$dir" ] || return 0
  [ -f "$dir/SKILL.md" ] || return 0
  name="$(skill_name "$dir")"
  if is_disabled_skill_name "$name"; then
    disabled_skill_skipped+=("$dir"); return 0
  fi
  local i
  for i in "${!names[@]}"; do
    if [ "${names[$i]}" = "$name" ]; then
      echo "跳过（重名，已在 ${paths[$i]}）：$dir" >&2
      return 0
    fi
  done
  names+=("$name"); paths+=("$dir")
}

# 取技能名：frontmatter 里的 name: 优先（本地改写的技能名不随上游目录改名而变）
skill_name() {
  local n
  n="$(sed -n '1{/^---[[:space:]]*$/!q};1,/^---[[:space:]]*$/p' "$1/SKILL.md" 2>/dev/null \
       | sed -n 's/^name:[[:space:]]*//p' | head -1 | tr -d '\r' \
       | sed 's/^["'"'"']//; s/["'"'"']$//; s/[[:space:]]*$//')"
  if [ -n "$n" ]; then printf '%s' "$n"; else basename "$1"; fi
}

# 源 1：dsh-extensions/skills/<分组>/**/SKILL.md
#   不限深度（上游层级不一：skills/<名>/、skills/<分类>/<名>/、.agents/skills/<名>/、
#   plugins/<插件>/skills/<名>/……深处还有更深的结构，硬编码层数会静默漏技能）。
#   排序按「路径深度优先，同深度优先 .dsh」：同一技能被多份副本携带时取 canonical 目录，
#   上游专门提供 DSH 适配时优先于 .agent/.claude 等通用分发副本。
#   排除测试/示例噪音，且**把跳过的列出来**（静默跳过是过去的教训）。
if [ -d "$DSH_EXT/skills" ]; then
  declare -a skipped=()
  declare -a disabled_skipped=()
  while IFS= read -r f; do
    d="$(dirname "$f")"
    case "$d" in
      */tests/*|*/test/*|*/fixtures/*|*/examples/*|*/sample*) skipped+=("$d"); continue ;;
    esac
    rel="${d#"$DSH_EXT"/skills/}"
    group="${rel%%/*}"
    if is_disabled_group "$group"; then disabled_skipped+=("$d"); continue; fi
    add_skill "$d"
  done < <(
    find "$DSH_EXT/skills" -mindepth 2 -type f -name SKILL.md \
      -not -path '*/.git/*' -not -path '*/node_modules/*' \
      -printf '%d\t%p\n' | awk -F '\t' '{print $1 "\t" ($2 ~ "/\\.dsh/" ? 0 : 1) "\t" $2}' \
      | sort -k1,1n -k2,2n -k3,3 | cut -f3-
  )
  if [ "${#skipped[@]}" -gt 0 ]; then
    echo "跳过（测试/示例噪音，共 ${#skipped[@]} 个）：" >&2
    for d in "${skipped[@]}"; do echo "  ${d#"$DSH_EXT"/}" >&2; done
  fi
  if [ "${#disabled_skipped[@]}" -gt 0 ]; then
    echo "跳过（skills.disabled 停用分组，共 ${#disabled_skipped[@]} 个）：" >&2
    for d in "${disabled_skipped[@]}"; do echo "  ${d#"$DSH_EXT"/}" >&2; done
  fi
  if [ "${#disabled_skill_skipped[@]}" -gt 0 ]; then
    echo "跳过（skills.disabled 停用技能，共 ${#disabled_skill_skipped[@]} 个）：" >&2
    for d in "${disabled_skill_skipped[@]}"; do echo "  ${d#"$DSH_EXT"/}" >&2; done
  fi
fi
# 源 2：ps-tool 仓自带技能（update-all 随它的 CLI，2026-11-17 从独立仓 update-app 并进 ps-tool）；
# 本机没有 ps-tool 时回落到 update-app skills/（同样的 SKILL.md 约定）
if [ -d "$PSTOOL" ]; then
  for sk in "$PSTOOL"/*/; do add_skill "$sk"; done
elif [ -d "$UPDATE_APP/skills" ]; then
  echo "ps-tool 技能源不存在（$PSTOOL），回落到 $UPDATE_APP/skills" >&2
  for sk in "$UPDATE_APP"/skills/*/; do add_skill "$sk"; done
fi
# 源 3：任意深度项目下的 .dsh/skills/<技能>
#   同样递归而非单层：`~/projects/*/.dsh/skills/` 这种一层 glob 会漏掉
#   `ps-tool/anim/.dsh/skills/`（4 个 anime 技能长期靠手工软链）与
#   `Other/_dsh_plugins_src/*/.dsh/skills/`——静默漏技能正是本脚本要消灭的失败模式。
while IFS= read -r f; do
  d="$(dirname "$f")"
  case "$d" in
    */tests/*|*/test/*|*/fixtures/*|*/examples/*|*/sample*) continue ;;
  esac
  if is_project_local_dir "$d"; then local_skipped+=("$d"); continue; fi
  add_skill "$d"
done < <(
  find "$PROJECTS_ROOT" -type d -name skills -path '*/.dsh/skills' \
    -not -path '*/snapshots/*' -prune -print0 2>/dev/null \
    | xargs -0 -r -I{} find {} -type f -name SKILL.md -print0 2>/dev/null \
    | xargs -0 -r -I{} sh -c 'printf "%s\t%s\n" "$(printf "%s" "$1" | tr -cd / | wc -c)" "$1"' _ {} \
    | sort -k1,1n -k2,2 | cut -f2-
)

if [ "${#names[@]}" -eq 0 ]; then echo "没有找到任何技能源，什么也没做。"; exit 0; fi

if [ "${#local_skipped[@]}" -gt 0 ]; then
  echo "项目级装载（不 hoist 全局，靠项目根 .dsh/skills 原生发现，共 ${#local_skipped[@]} 个）：" >&2
  for d in "${local_skipped[@]}"; do echo "  ${d#"$PROJECTS_ROOT"/}" >&2; done
fi

echo "受管技能 ${#names[@]} 个："
for i in "${!names[@]}"; do
  printf "  %-40s <- %s\n" "${names[$i]}" "${paths[$i]}"
done
echo
[ "$list_only" -eq 1 ] && exit 0

linked=0 repointed=0 refused=0
for i in "${!names[@]}"; do
  name="${names[$i]}"; src="${paths[$i]}"; target="${SKILLS_ROOT}/${name}"
  if [ -L "$target" ]; then
    current="$(readlink -f "$target" || true)"
    # 两边都取物理路径再比：Windows 上 ~/projects 是指向 ~/Project 的 junction，
    # 比字面量会每次都判成漂移、反复重指（且 ln 在某些环境直接失败）。
    srccanon="$(cd "$(dirname "$src")" 2>/dev/null && pwd -P)/$(basename "$src")"
    if [ "$current" = "$src" ] || { [ -n "$current" ] && [ "$current" = "$srccanon" ]; }; then
      :
    else
      echo "重指      ${name}  ${current:-<失效>}  ->  ${src}"
      run ln -sfn "$src" "$target"; repointed=$((repointed + 1))
    fi
  elif [ -e "$target" ]; then
    if [ "$force" -ne 1 ]; then
      echo "拒绝      ${name}（真实目录已存在，需 --force；原目录会先备份）" >&2
      refused=$((refused + 1)); continue
    fi
    ts="$(date +%Y%m%d-%H%M%S)"; dest="${BACKUP_ROOT}/${name}-${ts}"
    echo "备份+覆盖 ${name}  ->  ${dest}"
    run mkdir -p "$BACKUP_ROOT"; run mv "$target" "$dest"; run ln -sfn "$src" "$target"
    linked=$((linked + 1))
  else
    run ln -sfn "$src" "$target"; linked=$((linked + 1))
  fi
done

pruned=0
if [ "${#disabled_groups[@]}" -gt 0 ]; then
for g in "${disabled_groups[@]}"; do
  prefix="${DSH_EXT}/skills/${g}/"
  for link in "${SKILLS_ROOT}"/*; do
    [ -L "$link" ] || continue
    tgt="$(readlink "$link" 2>/dev/null || true)"
    case "$tgt" in
      "$prefix"*)
        echo "停用清扫  $(basename "$link")  ->  ${tgt#"$DSH_EXT"/skills/}"
        run rm -f -- "$link"; pruned=$((pruned + 1)) ;;
    esac
  done
done
fi
if [ "${#disabled_skill_names[@]}" -gt 0 ]; then
for n in "${disabled_skill_names[@]}"; do
  link="${SKILLS_ROOT}/${n}"
  if [ -L "$link" ]; then
    echo "停用清扫  $n"
    run rm -f -- "$link"; pruned=$((pruned + 1))
  elif [ -e "$link" ]; then
    echo "跳过停用（$n 是真实目录，不动）：$link" >&2
  fi
done
fi

local_pruned=0
if [ "${#local_skipped[@]}" -gt 0 ]; then
for d in "${local_skipped[@]}"; do
  n="$(skill_name "$d")"
  link="${SKILLS_ROOT}/${n}"
  [ -L "$link" ] || continue
  tgt="$(readlink "$link" 2>/dev/null || true)"
  canon="$(readlink -f "$link" 2>/dev/null || true)"
  # 只清扫确实指向该项目的链接；同名技能若由别处（扩展仓/其它项目）来源则不动
  if [ "$tgt" != "$d" ] && [ "$canon" != "$d" ]; then continue; fi
  echo "项目级外移  $n（移除全局链接，改由项目根发现）"
  run rm -f -- "$link"; local_pruned=$((local_pruned + 1))
done
fi

echo
echo "完成：新建 ${linked}，重指 ${repointed}，拒绝 ${refused}，停用清扫 ${pruned}，项目级外移 ${local_pruned}。"
[ "$dry_run" -eq 1 ] && echo "（dry-run，未做任何改动）"
[ "$refused" -gt 0 ] && { echo "有 ${refused} 项被拒绝：加 --force 覆盖（先备份到 ${BACKUP_ROOT}）。" >&2; exit 1; }
exit 0
