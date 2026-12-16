# 选择检查

从仓库根目录运行。进入子目录后可先执行 `cd "$(git rev-parse --show-toplevel)"`。摘要读取[归档报告](../../../../docs/九期/)，计划引用[当前前端命令](../../../../web/package.json)。切换版本后先核对这两项。

```sh
qa=.agents/skills/stretch-mesh-qa/scripts
python3 -B "$qa/scan_brief.py" --summary --ids 13,14
python3 -B "$qa/scan_brief.py" docs/九期/旧版肌束越界.json --top 2
python3 -B "$qa/check_plan.py" --level L1 --issue atlas --ids 39 --lod mobile
python3 -B "$qa/check_plan.py" --level L2 --issue axilla --ids 14
python3 -B "$qa/check_plan.py" --level L3
```

## 看哪一层

| --issue | L1 检查 | L2 扩展 |
|---|---|---|
| contour | 指定动作的双侧轮廓、局部折角 | 增加逐帧回程 |
| shoulder、axilla、pectoral | 肩臂和腋下轮廓、教学肌束边界 | 关联动作、回程、窗口投影和双档图谱。胸大肌另查两版弦线 |
| hip-knee | 髋膝体表轮廓 | 补体表连续碰撞、实际播放、图谱和历史反例 |
| hand | 手部动作图谱端点。第 4 项加跑共用支撑检查，含交扣与头部接触 | 关联第 4、39、40 项，补连续碰撞、回程、三速和跨架构反例 |
| skin | 体表整网格自交及线性扫掠 | 补逐帧跟练，有第 39 项时另查三速 |
| fascicle | 各教学肌束与皮肤边界 | 补共用约束涉及的编号，用逗号传入 |
| atlas | 单档端点的七类图谱相交 | 两档 21 等分、历史帧和关键动作 |
| volume、bone | 指定动作的肌肉体积或骨骼刚性 | 两档加密。独立骨间穿入深度需 L3 的骨骼检查 |

局部检查需在 `web/` 装好锁定的依赖。判定肌肉缝隙或穿模时，先核对问题发生在哪个视图。手部交扣还需在原机位看十指顺序，体表轮廓检查没有逐指测量。局部图谱默认移动档，精细档指定 `--lod desktop`。规划器只打印 Bash 命令，命令中的工作目录由 `mktemp` 新建。不要把未经检查的输出管道给 shell。先读计划，再运行需要的部分。

## 读结果

- `scan_brief.py` 接收一个报告文件、一轮扫描的根目录或 `--summary`。按动作筛选时，无法分到动作的整轮计时和独立骨骼数据仍是全局信息。`--top 0` 只看计数。
- 退出码 0 表示所选范围内没有已记录的问题，1 表示有异常，2 表示输入无效、证据不全或无法识别。实际错误样本由完整报告复核。不要把不同问题类别的动作数相加。
- `--plan` 只核算输入。粗网格、端点、历史帧、单个视图均不能替代完整验收。检查结果只对输入版本有效，归档校验通过也不能代替重测新模型。
- 正式复测遵循[工程验收流程](../../../../web/README.md#完整验收)。先在仓库根目录生成 L3 计划。安装 Python 几何依赖、Playwright 与 Chrome，配置 `PYTHON` 及本次生产预览地址 `STRETCH_PREVIEW_URL`。同机性能比较使用固定对照构建，浏览器支撑点与姿态检查要等 `stretch-skin-drawn`。发布操作需有用户授权。
