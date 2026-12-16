"""Print a serial Bash checklist for this repository. Never execute a scan."""
import argparse

# These groups capture regressions with shared constraints, not arbitrary neighbours.
RELATED = {
    "contour": (),
    "axilla": (13, 14, 17),
    "pectoral": (7, 8),
    "shoulder": (2, 8, 9, 18, 19, 25),
    "hand": (4, 39, 40),
    "hip-knee": (22, 27, 29, 35),
    "volume": (37,),
    "atlas": (13, 39, 40),
    "skin": (),
    "fascicle": (),
    "bone": (),
}


def selection(raw):
    try:
        ids = [int(x) for x in raw.split(",")]
    except ValueError as exc:
        raise argparse.ArgumentTypeError("请用逗号分隔动作编号") from exc
    if len(set(ids)) != len(ids) or not all(1 <= i <= 40 for i in ids):
        raise argparse.ArgumentTypeError("请提供不重复的 1–40 动作编号")
    return ids


def atlas(ids, lod, steps, output):
    target = f"npm run survey:atlas -- --strict --indexed --jobs 1 --ids {ids} --lod {lod} --steps {steps}"
    return [target + ' --plan', target + f' --output "$work/{output}.json"']


def local(level, issue, selected, lod):
    regression = level == "L2"
    ids = sorted(set(selected).union(RELATED[issue] if regression else ()))
    group = ",".join(map(str, ids))
    diagnostic = "修复回归" if regression else "定位异常"
    commands = [f"# {level} {diagnostic}，动作 {group}。局部结果不可签发全书验收。"]
    if issue in ("contour", "axilla", "shoulder", "pectoral", "hip-knee") or (regression and issue == "hand"):
        contour = f"npm run validate:contours -- --ids {group}"
        commands.append(contour + ' --output "$work/contours.json"')
        if regression:
            commands.append(contour + ' --returns --output "$work/returns.json"')
    if issue in ("fascicle", "axilla", "pectoral", "shoulder"):
        commands.append(f'npm run validate:containment -- --ids {group} --output "$work/fascicles.json"')
        if regression and issue in ("axilla", "pectoral", "shoulder"):
            commands += ["# 专项投影另覆盖共用窗口，包含非选中动作。", "npm run validate:windows",
                         'VALIDATION_REPORT_DIR="$work" npm run validate:axilla']
    if regression and issue == "pectoral":
        commands.append('npm run validate:pectoral -- --output "$work/pectoral.json"')
    if issue in ("volume", "bone"):
        mode = "muscle" if issue == "volume" else "skeleton"
        layers = "" if regression else " --lod " + lod
        commands += [f'npm run validate:rigidity -- --ids {group} --mode {mode}{layers} --jobs 1 '
                     f'--steps {100 if regression else 10} --output "$work/rigidity.json"']
        if issue == "bone":
            commands.append("# 刚性检查不能判定独立骨骼穿入深度。骨间检查不支持按编号筛选，见 L3。")
    if issue == "hand" and 4 in ids:
        commands += ["# 第 4 项十指交扣与头部支点在共用支撑检查中，另覆盖其他支点。", "npm run validate:supports"]
    if issue == "skin" or (regression and issue in ("hand", "hip-knee")):
        skin = "npm run validate:collisions -- --threads 1 --ids " + group.replace(",", " ")
        commands += ['"${PYTHON:-python3}" -B scripts/ipc_runtime.py',
                     skin + ' --steps 100 --output "$work/skin.json"']
        if regression:
            commands.append(skin + ' --replay --output "$work/play.json"')
            if 39 in ids:
                commands.append('npm run validate:collisions -- --threads 1 --ids 39 --mistake-rates --output "$work/wrist.json"')
    if issue in ("atlas", "hand") or (regression and issue in ("axilla", "shoulder", "pectoral", "hip-knee")):
        commands += atlas(group, "both" if regression else lod, 21 if regression else 1, "atlas")
        if regression:
            commands.append('# 历史异常独立复测，覆盖两档全部捕获样本。')
            commands.append('npm run validate:atlas-cases -- --output "$work/history.json"')
            if 39 in ids:
                commands.append('npm run validate:atlas-precision -- --output "$work/finger.json"')
    return commands


def release():
    # Never silently fall back to a multi-hour CPU run. Keep web/README.md authoritative.
    return r'''# L3 正式验收。Apple Silicon + Metal，完整依赖与替代流程见 web/README.md。
# 30 分钟上限仅覆盖 validate:scan。下面各项按顺序运行，任一失败即停止。
# 预先指定生产预览地址，另一个终端用 npm run preview 提供刚构建的 dist。
: "${STRETCH_PREVIEW_URL:?请设置本次生产预览地址，带末尾斜线}"
npm run test:scan
"${PYTHON:-python3}" -B -c 'import numpy, scipy, igl; from igl.copyleft.cgal import remesh_self_intersections'
"${PYTHON:-python3}" -B scripts/ipc_runtime.py
npm run build
npm run build:review
"${PYTHON:-python3}" -B scripts/compare_performance.py --verify ../docs/九期-网页性能.json --assets dist
npm run validate:scan -- --plan
npm run validate:scan -- --full --output "$work/all"
python3 -B ../.agents/skills/stretch-mesh-qa/scripts/scan_brief.py "$work/all"
npm run validate
npm run validate:packed -- --dist dist --dense
bash scripts/compare_motion.sh 8f7f38a85106d00ec0ef2dcef9a67b11822b5215 "$work/motion.json"
CONTOUR_STRESS=1 npm run validate:profiles
npm run validate:exposure -- --catalogue "$work/shoulders.json"
node scripts/anatomy/cage/verify.mjs --report "$work/cage.json"
npm run validate:arm-volume -- --output "$work/arm37.json"
npm run validate:rigidity -- --strict --steps 100 --jobs 4 --output "$work/rigidity.json"
"${PYTHON:-python3}" -B scripts/anatomy/refine/test_envelope.py
for breath in 0 1; do
  STRETCH_BREATH=$breath npm run validate:collisions -- --steps 100 --output "$work/skin-$breath.json"
done
STRETCH_BREATH=0.5 npm run validate:collisions -- --steps 200 --output "$work/skin-mid.json"
npm run validate:collisions -- --replay --output "$work/replay.json"
npm run validate:collisions -- --mistake-rates --ids 39 --output "$work/wrist.json"
npm run validate:shoulders
npm run validate:performance
# 确认预览指向本次生产构建。
node scripts/check_interactions.cjs dist
for test in model_loading anatomy_views phase_playback catalogue_draws muscle_views; do
  node "scripts/check_$test.cjs" "$STRETCH_PREVIEW_URL"
done
node scripts/check_review.cjs "${STRETCH_PREVIEW_URL}review/"
# 发布需另行授权。模型或页面性能变更还需按 web/README.md 在参考机与前版交替实测。'''.splitlines()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--level", choices=("L0", "L1", "L2", "L3"))
    parser.add_argument("--issue", choices=sorted(RELATED))
    parser.add_argument("--ids", type=selection, help="动作编号，逗号分隔")
    parser.add_argument("--lod", choices=("desktop", "mobile"))
    args = parser.parse_args()
    level = args.level or ("L1" if args.issue or args.ids else "L0")
    if level in ("L1", "L2") and not args.ids:
        parser.error("L1 和 L2 需要 --ids")
    if level == "L3" and (args.ids or args.issue):
        parser.error("L3 覆盖全部动作和区域，不接受筛选")
    if level == "L0" and args.issue:
        parser.error("L0 汇总各类报告，请用 --ids 筛选动作")
    if args.lod and (level != "L1" or args.issue not in ("atlas", "volume", "bone", "hand")):
        parser.error("--lod 仅用于 L1 的 atlas、volume、bone 或 hand")
    print("# 从仓库根目录按顺序运行以下 Bash 命令。此工具只打印计划。")
    if level == "L0":
        extra = " --ids " + ",".join(map(str, args.ids)) if args.ids else ""
        print("python3 -B .agents/skills/stretch-mesh-qa/scripts/scan_brief.py --summary" + extra)
        return
    commands = release() if level == "L3" else local(level, args.issue or "contour", args.ids, args.lod or "mobile")
    print("(")
    print("set -eu")
    print("cd web")
    print("export STRETCH_SCAN_WORKERS=" + ("4" if level == "L3" else "1"))
    print("export GOMAXPROCS=1 OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 VECLIB_MAXIMUM_THREADS=1")
    print('work=$(mktemp -d)')
    print('echo "$work"')
    print(*commands, sep="\n")
    print(")")


if __name__ == "__main__":
    main()
