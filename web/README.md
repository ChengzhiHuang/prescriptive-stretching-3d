# Web 3D 动态人体解剖伴读前端（`web/`）

本目录为《精准拉伸》纯 3D 动态人体解剖伴读系统的前端工程（Vite + TypeScript + Three.js，零后端依赖，不含任何 PDF 阅读组件或原书文本），内置全书 **40 个拉伸动作**三维骨骼肌束模型与 **14 套疼痛缓解处方**导览。

已发布版本见 [GitHub Pages](https://chengzhihuang.github.io/prescriptive-stretching-3d/)。在本目录运行 `npm run dev` 可查看工作区的最新版本。

支持桌面端宽屏三栏工作台与手机端竖屏 / 横屏自适应跟练视图（触控旋转缩放、四阶段实时读秒、疼痛处方快捷切换及正误代偿对比）。完整功能与使用说明请见仓库根目录 [`../README.md`](../README.md)。

人体网格和渲染代码并行加载。加载较慢或失败时显示程序化模型，完整网格到达后自动接替。资产版本、许可和重新导出步骤见[人体模型来源](src/assets/README.md)。

[全身接触修复与验收](../docs/全身接触修复与验收.md)包含 40 个动作的正误演示、连续碰撞数据、手部支撑距离和同机位视频。肌肉层和骨骼层按需获取，见[解剖资产](../docs/解剖资产.md)和[模型授权](public/anatomy/LICENSE.md)。[中英文动作复核](../docs/中英文动作复核.md)列出各动作的页码、技术细节和图文分歧。

[组织相交与肩带投影验收](../docs/图谱接触面与全书复测.md)记录两档图谱的检查方法和适用范围。使用 `npm run validate:exposure` 检查肩带，使用 `npm run survey:atlas -- --steps 10 --strict --output /tmp/atlas.json` 对 40 项做分区相交检查，后者需要 C++17 编译器。加 `--detail` 可列出全部相交部件对，加 `--strict` 会在检出任意相交时返回失败。默认生成清单，若双手之间有组织穿插也会失败。

## 历史验收记录

[第二阶段运动解剖与碰撞验收](../docs/全身运动解剖与碰撞验收.md)保留重构前后的模型图及本轮修复前的穿插记录。

[第一阶段体表与性能复测](../docs/人体重构与性能复测.md)保留此前的基线。早期动作、接触误差和性能记录见 [3D 动作与性能验收](../docs/3D动作与性能验收.md)。

局部透视的串色修正、坐姿腰方肌同机位对照图和全书逐项结果见 [肌束显示验收](../docs/全书肌束显示验收.md)。

抬臂同机位对照、肘髋膝近景和 40 项动作的关节检查见 [全书关节蒙皮验收](../docs/全书关节蒙皮验收.md)。

右后肩截图角度的修形对照、四步按钮录屏及当时的性能数据见 [后肩与阶段播放验收](../docs/后肩与阶段播放验收.md)。

## 常用脚本

```sh
npm install       # 安装依赖
npm run dev       # 启动本地开发服务器 (http://127.0.0.1:5173/)
npm run validate  # 校验 40 个动作的模型路径长度、透视、接触、关节、肌束与播放
npm run validate:playback # 全书阶段推进、发力、暂停及切步连续性
npm run validate:muscles  # 肌束表面、纤维朝向、抗阻形变与关节连续性
npm run validate:joints   # 双侧肩、肘、髋、膝的网格变形与过渡采样
npm run validate:contacts # 单独运行蒙皮体表接触与防穿模采样校验
npm run validate:supports # 叠手、托头、后颈、锁骨和扶膝的 5 毫米支点检查
npm run validate:atlas    # 两档骨骼与肌肉、缓存和异常处理
npm run validate:containment # 背阔肌肌束、肌腱和起止点
# 以下 IPC 测试需要安装 ipctk 和 numpy，详见验收报告
npm run validate:shoulders # 第 9、13、14 项全身体表静态自交与连续碰撞
npm run validate:collisions -- --steps 10 --output /tmp/stretch-contacts.json # 静态或连续碰撞均令检查失败
npm run validate:collisions -- --steps 100 --output /tmp/stretch-dense.json # 全量加密检查
npm run survey:contacts -- --ids 13 14 --output /tmp/stretch-survey.json # 指定动作，仅输出报告
npm run build     # TypeScript 类型检查并构建静态站点至 dist/
npm run preview   # 本地预览生产构建产物 (http://127.0.0.1:4173/)
```
