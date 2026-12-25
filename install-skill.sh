#!/usr/bin/env bash
#
# install-skill.sh —— 把「受管技能源」软链进运行时技能目录 ~/.dsh/skills/
#
# 技能源（三处，全部是权威来源，运行时只放软链）：
#   1. <dsh-extensions>/skills/<分组>/**/SKILL.md   ← 按上游仓库分组；技能目录 = 含 SKILL.md 的目录
#      （上游把技能放在不同层级：skills/<名>/、skills/<分类>/<名>/、.agents/skills/<名>/、
#        plugins/<插件>/skills/<名>/……所以按 SKILL.md 递归发现，而不是写死两级）
#   2. <ps-tool>/.dsh/skills/<技能>/              ← 项目程序仓自带的技能（update-all 等）
#      没有 ps-tool（非 Linux 生产机）时回落到 <projects>/update-app/skills/<技能>/
#   3. ~/projects/<项目>/**/.dsh/skills/<技能>/    ← 项目专用技能（各项目自己的仓）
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
#   ./install-skill.sh --list      # 列出受管技能及其来源，不安装（不要求技能根存在）
#   ./install-skill.sh --deep      # 项目技能源不限扫描深度（默认见 DSH_SKILLS_PROJECTS_DEPTH）
#   DSH_HOME=~/.dsh-dev ./install-skill.sh       # 安装到 dev home
#   DSH_SKILLS_ROOT=/tmp/skills ./install-skill.sh  # 写到指定暂存目录
#   DSH_SKILLS_PROJECTS_DEPTH=8 ./install-skill.sh  # 项目技能扫描深度（默认 5；0 = 不限）
#
# Windows（Git Bash）：
#   MSYS=winsymlinks:nativestrict "C:\Program Files\Git\bin\bash.exe" -lc \
#     'cd "$HOME/projects/MyAI/dsh-extensions" && ./install-skill.sh --force'
#   ⚠️ 必须带 MSYS=winsymlinks:nativestrict：否则 MSYS 的 `ln -s` **静默复制**而不是建符号链接，
#      运行时目录又会塞满副本（2026-10-15 实测：255 个技能全是副本）。建链接需要管理员
#      或开发者模式。WSL 的 bash 不要用（$HOME 与 /mnt/c 语义不同，会创建 WSL 侧链接）。
#   ⚠️ 覆盖真实目录是 `mv` 到 ~/.dsh/skill-backups/ 后再建链接：备份与运行时同卷，是改名不是拷贝。
#
# 性能（2026-12-17 本机实测，333 个受管技能）：
#   #   稳态 --dry-run 21.2~22.4s -> 1.1~1.2s；全新安装 22.5s -> 2.8s；幂等重跑 1.4s。
#   - 源 3 不再遍历 ~/projects 全树：`.dsh` 目录按深度上限（默认 5 层）查找，并跳过
#     snapshots/node_modules/.git/target 等噪音目录。本机 UE 源码树有 31 万个目录，
#     原先每次安装都要走一遍（约 11s）。更深的自定义布局用 --deep 或不限深度环境变量。
#   - 停用分组/停用技能清扫改为对 ~/.dsh/skills 的单遍扫描（find %y/%f/%l）：原来每个停用组
#     都遍历全部链接，191 行停用清单 × 354 个链接 ≈ 5.9s，现在约 0.1s。
#   - 名字解析、去重、停用清单匹配改用 bash 内建（关联数组 + 参数展开），不再每个技能起
#     sed/tr/awk 子进程。
#   - 软链核对：一次 find 读出现有条目，字面量已一致的最常见路径零子进程；其余批量
#     readlink -f。旧实现每个链接各起 readlink + readlink -f（333×2 进程，约 2.2s）。
#
# 依赖：bash 4+（关联数组）。Git Bash 5.x 满足；macOS 自带 bash 3.2 不支持。
set -euo pipefail

if [ "${BASH_VERSINFO[0]}" -lt 4 ]; then
  echo "需要 bash 4+（关联数组）：当前 ${BASH_VERSION}" >&2
  exit 2
fi

# pwd -P：把脚本路径解析成物理路径，源和链接目标才能用字面量/readlink -f 直接比（Windows junction 同理）。
DSH_EXT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

print_help() {  # 打印文件头的注释块（到 set -euo pipefail 为止），随文档一起改，不会再截断
  awk 'NR > 1 && /^set -euo pipefail$/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
}

dry_run=0 force=0 list_only=0 deep=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    --force)   force=1 ;;
    --list)    list_only=1 ;;
    --deep)    deep=1 ;;
    -h|--help) print_help; exit 0 ;;
    *) echo "未知参数：$arg（试用 --help）" >&2; exit 2 ;;
  esac
done

# 项目技能源的扫描深度：.dsh 目录离 PROJECTS_ROOT 的最大层数。
# 生产机上 ~/projects/unrealengine 的 UE 源码树有 18 万个目录，全树扫一次的固定成本约 11s，
# 而真实项目技能都在 <项目>/.dsh/skills（1 层）或 <项目>/<子仓>/.dsh/skills（2 层）。
PROJECTS_DEPTH="${DSH_SKILLS_PROJECTS_DEPTH:-5}"
case "$PROJECTS_DEPTH" in
  ''|*[!0-9]*) echo "DSH_SKILLS_PROJECTS_DEPTH 必须是 ≥0 的整数：$PROJECTS_DEPTH" >&2; exit 2 ;;
esac
if [ "$deep" -eq 1 ]; then PROJECTS_DEPTH=0; fi

# 停用清单（skills.disabled）：每行一条，# 开头为注释。
#   - 纯名字（不含 /）= skills/ 下的组目录名 → 整组不安装；
#   - skill:<技能名> = 按 frontmatter name 停用单个技能（用于按使用数据裁剪大库）。
#   两种都会清扫运行时指向停用源的软链；源仓内容不动。
DISABLED_FILE="${DSH_EXT}/skills.disabled"
declare -a disabled_groups=() disabled_skill_names=()
declare -A disabled_group_map=() disabled_skill_map=()
if [ -f "$DISABLED_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="${line//[[:space:]]/}"
    [ -n "$line" ] || continue
    case "$line" in
      skill:*) _n="${line#skill:}"; disabled_skill_names+=("$_n"); disabled_skill_map["$_n"]=1 ;;
      *) disabled_groups+=("$line"); disabled_group_map["$line"]=1 ;;
    esac
  done < "$DISABLED_FILE"
fi
# 项目级装载清单（skills.project-local）：每行一个 ~/projects 下的项目目录名。
# 列入项目的 <项目>/.dsh/skills/<技能> 不再 hoist 到 ~/.dsh/skills，改由 DSH 原生的
# 「项目根 .dsh/skills 发现」在该项目（含子目录）会话里装载；同时清扫已有全局软链。
PROJECT_LOCAL_FILE="${DSH_EXT}/skills.project-local"
declare -a project_local=()
declare -A project_local_map=()
if [ -f "$PROJECT_LOCAL_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="${line//[[:space:]]/}"
    [ -n "$line" ] || continue
    project_local+=("$line"); project_local_map["$line"]=1
  done < "$PROJECT_LOCAL_FILE"
fi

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

run() { if [ "$dry_run" -eq 1 ]; then echo "  [dry-run] $*"; else "$@"; fi; }

declare -a names=() paths=()
declare -a disabled_skill_skipped=()
declare -a local_skipped=()
declare -A seen_name=()

# 取技能名：frontmatter 里的 name: 优先（本地改写的技能名不随上游目录改名而变）。
# 纯 bash 实现（原版每个技能起 4 个 sed/tr/head 子进程）：容忍 UTF-8 BOM、CRLF、
# 带引号的 name、行尾空白；没有 frontmatter 或没有 name: 时回落到目录名。
skill_name() {
  local dir="$1" file="$1/SKILL.md" line name="" opened=0
  [ -f "$file" ] || { printf '%s' "${dir##*/}"; return 0; }
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [ "$opened" -eq 0 ]; then
      line="${line#$'\xef\xbb\xbf'}"
      case "$line" in
        "---"|"---"[[:space:]]*) opened=1; continue ;;
        *) break ;;  # 第一行不是 ---：没有 frontmatter，用目录名
      esac
    fi
    case "$line" in
      "---"|"---"[[:space:]]*) break ;;  # frontmatter 结束
      name:*)
        name="${line#name:}"
        name="${name#"${name%%[![:space:]]*}"}"   # 去首部空白
        name="${name%"${name##*[![:space:]]}"}"   # 去尾部空白
        case "$name" in
          \"*\") name="${name#\"}"; name="${name%\"}" ;;
          \'*\') name="${name#\'}"; name="${name%\'}" ;;
        esac
        break ;;
    esac
  done < "$file"
  if [ -n "$name" ]; then printf '%s' "$name"; else printf '%s' "${dir##*/}"; fi
}

add_skill() {  # $1 = 技能目录；名字优先取 frontmatter 的 name:，否则用目录名
  local dir="${1%/}" name
  [ -d "$dir" ] || return 0
  [ -f "$dir/SKILL.md" ] || return 0
  name="$(skill_name "$dir")"
  [ -n "$name" ] || name="${dir##*/}"
  if [ -n "${disabled_skill_map[$name]:-}" ]; then
    disabled_skill_skipped+=("$dir"); return 0
  fi
  if [ -n "${seen_name[$name]:-}" ]; then
    echo "跳过（重名，已在 ${seen_name[$name]}）：$dir" >&2
    return 0
  fi
  seen_name["$name"]="$dir"
  names+=("$name"); paths+=("$dir")
}

# 源 1：dsh-extensions/skills/<分组>/**/SKILL.md
#   不限深度（上游层级不一：skills/<名>/、skills/<分类>/<名>/、.agents/skills/<名>/、
#   plugins/<插件>/skills/<名>/……深处还有更深的结构，硬编码层数会静默漏技能）。
#   排序按「路径深度优先，同深度优先 .dsh」：同一技能被多份副本携带时取 canonical 目录，
#   上游专门提供 DSH 适配时优先于 .agent/.claude 等通用分发副本。
#   排除测试/示例噪音，且**把跳过的列出来**（静默跳过是过去的教训）。
if [ -d "$DSH_EXT/skills" ]; then
  declare -a skipped=() disabled_skipped=()
  while IFS= read -r f; do
    d="${f%/*}"
    case "$d" in
      */tests/*|*/test/*|*/fixtures/*|*/examples/*|*/sample*) skipped+=("$d"); continue ;;
    esac
    rel="${d#"$DSH_EXT"/skills/}"
    group="${rel%%/*}"
    if [ -n "${disabled_group_map[$group]:-}" ]; then disabled_skipped+=("$d"); continue; fi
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
# 若 ps-tool 列入 skills.project-local，则尊重项目级装载，不再硬提升到全局；
# 本机没有 ps-tool 时回落到 update-app skills/（同样的 SKILL.md 约定）
if [ -d "$PSTOOL" ]; then
  if [ -z "${project_local_map[ps-tool]:-}" ]; then
    for sk in "$PSTOOL"/*/; do add_skill "$sk"; done
  elif [ "${PSTOOL#"$PROJECTS_ROOT"/}" = "$PSTOOL" ]; then
    for sk in "$PSTOOL"/*/; do [ -f "${sk%/}/SKILL.md" ] && local_skipped+=("${sk%/}"); done
  fi
elif [ -d "$UPDATE_APP/skills" ] && [ -z "${project_local_map[ps-tool]:-}" ]; then
  echo "ps-tool 技能源不存在（$PSTOOL），回落到 $UPDATE_APP/skills" >&2
  for sk in "$UPDATE_APP"/skills/*/; do add_skill "$sk"; done
fi
# 源 3：任意深度项目下的 .dsh/skills/<技能>
#   按 .dsh 目录找（不遍历全树）：深度上限默认 5 层，可用 --deep 或 DSH_SKILLS_PROJECTS_DEPTH=0 放开。
#   跳过 snapshots/node_modules/.git/target 等噪音目录（MaxAI/snapshots 下有会话夹具的 .dsh）。
#   同样递归而非单层：`~/projects/*/.dsh/skills/` 这种一层 glob 会漏掉
#   `ps-tool/anim/.dsh/skills/`（4 个 anime 技能长期靠手工软链）与
#   `Other/_dsh_plugins_src/*/.dsh/skills/`——静默漏技能正是本脚本要消灭的失败模式。
project_of() {  # $1 = 技能目录；打印它所属的 ~/projects 子目录名
  case "$1" in
    "$PROJECTS_ROOT"/*) _p="${1#"$PROJECTS_ROOT"/}"; printf '%s' "${_p%%/*}" ;;
    *) return 1 ;;
  esac
}
if [ -d "$PROJECTS_ROOT" ]; then
  if [ "$PROJECTS_DEPTH" -gt 0 ]; then
    _depth_args=(-maxdepth "$PROJECTS_DEPTH")
    echo "项目技能扫描：${PROJECTS_ROOT}（.dsh 深度 ≤ ${PROJECTS_DEPTH}；--deep 不限）" >&2
  else
    _depth_args=()
    echo "项目技能扫描：${PROJECTS_ROOT}（不限深度）" >&2
  fi
  while IFS= read -r f; do
    d="${f%/SKILL.md}"
    case "$d" in
      */tests/*|*/test/*|*/fixtures/*|*/examples/*|*/sample*) continue ;;
    esac
    if _proj="$(project_of "$d")" && [ -n "${project_local_map[$_proj]:-}" ]; then
      local_skipped+=("$d"); continue
    fi
    add_skill "$d"
  done < <(
    find "$PROJECTS_ROOT" "${_depth_args[@]}" \
      \( -name snapshots -o -name node_modules -o -name .git -o -name target \
         -o -name .venv -o -name .cache -o -name __pycache__ \) -prune -o \
      -type d -name .dsh -print0 2>/dev/null \
      | xargs -0 -r -I{} sh -c 's="$1/skills"; [ -d "$s" ] && find "$s" -type f -name SKILL.md -print0' _ {} \
      | xargs -0 -r -I{} sh -c 'printf "%s\t%s\n" "$(printf "%s" "$1" | tr -cd / | wc -c)" "$1"' _ {} \
      | sort -k1,1n -k2,2 | cut -f2-
  )
fi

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

[ -d "$SKILLS_ROOT" ] || { echo "技能根不存在：$SKILLS_ROOT" >&2; exit 1; }

linked=0 repointed=0 refused=0
# 先用一次 find 读出技能根下现有条目（类型 + 软链字面量），再对需要核对的软链做**批量**
# readlink -f：稳态时 333 个链接全部物理指向本源，只需 2 个子进程（旧实现 333×2）。
declare -A entry_kind=() entry_literal=()
while IFS=$'\t' read -r -d '' kind base tgt; do
  entry_kind["$base"]="$kind"; entry_literal["$base"]="$tgt"
done < <(find "$SKILLS_ROOT" -mindepth 1 -maxdepth 1 -printf '%y\t%f\t%l\0' 2>/dev/null)
declare -a pend_name=() pend_path=() pend_src=()
for i in "${!names[@]}"; do
  name="${names[$i]}"; src="${paths[$i]}"; target="${SKILLS_ROOT}/${name}"
  kind="${entry_kind[$name]:-}"
  if [ "$kind" = "l" ]; then
    if [ "${entry_literal[$name]:-}" = "$src" ]; then
      continue  # 字面量已指向本源：最常见
    fi
    # 字面量不同（~/.dsh/skills 的老链接常指向 projects-legacy 别名，或失效软链）：
    # 统一攒起来批量解析物理路径（DSH_EXT/PROJECTS_ROOT 已用 pwd -P 规范化）。
    pend_name+=("$name"); pend_path+=("$target"); pend_src+=("$src")
  elif [ -n "$kind" ]; then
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
if [ "${#pend_name[@]}" -gt 0 ]; then
  mapfile -t resolved < <(readlink -f -- "${pend_path[@]}" 2>/dev/null || true)
  batch_ok=0; [ "${#resolved[@]}" -eq "${#pend_name[@]}" ] && batch_ok=1
  for i in "${!pend_name[@]}"; do
    if [ "$batch_ok" -eq 1 ]; then
      current="${resolved[$i]:-}"
    else
      current="$(readlink -f "${pend_path[$i]}" 2>/dev/null || true)"  # 软链环等异常回退逐条
    fi
    if [ -n "$current" ] && [ "$current" = "${pend_src[$i]}" ]; then continue; fi
    echo "重指      ${pend_name[$i]}  ${current:-<失效>}  ->  ${pend_src[$i]}"
    run ln -sfn "${pend_src[$i]}" "${pend_path[$i]}"; repointed=$((repointed + 1))
  done
fi

# 停用清扫：对 ~/.dsh/skills 单遍扫描（旧实现是「每个停用组 × 每个链接」各起一次 readlink）。
pruned=0
if [ "${#disabled_groups[@]}" -gt 0 ] || [ "${#disabled_skill_names[@]}" -gt 0 ]; then
  # 一次 find 读出全部条目与软链目标（GNU find %y/%f/%l）：354 个链接只起 1 个进程，
  # 不再是每个链接各起一次 readlink。
  while IFS=$'\t' read -r -d '' kind base tgt; do
    link="${SKILLS_ROOT}/${base}"
    if [ -n "${disabled_skill_map[$base]:-}" ]; then
      if [ "$kind" = "l" ]; then
        echo "停用清扫  $base"
        run rm -f -- "$link"; pruned=$((pruned + 1))
      else
        echo "跳过停用（$base 是真实目录，不动）：$link" >&2
      fi
      continue
    fi
    [ "${#disabled_groups[@]}" -gt 0 ] || continue
    [ "$kind" = "l" ] || continue
    case "$tgt" in
      "$DSH_EXT"/skills/*)
        rel="${tgt#"$DSH_EXT"/skills/}"
        grp="${rel%%/*}"
        if [ -n "${disabled_group_map[$grp]:-}" ]; then
          echo "停用清扫  $base  ->  ${rel}"
          run rm -f -- "$link"; pruned=$((pruned + 1))
        fi ;;
    esac
  done < <(find "$SKILLS_ROOT" -mindepth 1 -maxdepth 1 -printf '%y\t%f\t%l\0' 2>/dev/null)
fi

local_pruned=0
if [ "${#local_skipped[@]}" -gt 0 ]; then
  for d in "${local_skipped[@]}"; do
    n="$(skill_name "$d")"
    link="${SKILLS_ROOT}/${n}"
    [ -L "$link" ] || continue
    tgt="$(readlink "$link" 2>/dev/null || true)"
    if [ "$tgt" != "$d" ]; then
      canon="$(readlink -f "$link" 2>/dev/null || true)"
      [ "$canon" = "$d" ] || continue
    fi
    echo "项目级外移  $n（移除全局链接，改由项目根发现）"
    run rm -f -- "$link"; local_pruned=$((local_pruned + 1))
  done
fi

echo
echo "完成：新建 ${linked}，重指 ${repointed}，拒绝 ${refused}，停用清扫 ${pruned}，项目级外移 ${local_pruned}。"
[ "$dry_run" -eq 1 ] && echo "（dry-run，未做任何改动）"
[ "$refused" -gt 0 ] && { echo "有 ${refused} 项被拒绝：加 --force 覆盖（先备份到 ${BACKUP_ROOT}）。" >&2; exit 1; }
exit 0
