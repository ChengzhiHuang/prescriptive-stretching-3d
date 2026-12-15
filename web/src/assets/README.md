# 人体网格

`human.glb` 基于 MakeHuman 的 hm08 核心人体网格、默认骨骼地标和原始蒙皮权重。底模来自 Data Collection AB、Joel Palmius 和 Jonas Hauquier。三份源素材都使用 CC0 1.0。 [MakeHuman 素材许可](https://github.com/makehumancommunity/makehuman/blob/a8bc2d54ff0ac92e78ff71431b1023eda42bf482/LICENSE.md#c-the-license-for-the-bundled-assets)

素材锁定到 MakeHuman 提交 `a8bc2d54ff0ac92e78ff71431b1023eda42bf482`。以米为单位，Y 轴向上，Z 轴向前。原始蒙皮拟合到 20 个逻辑关节，头颈共用一圈顶点。开放颈圈以上按截面放样，只保留颅顶、下颌和颈部轮廓，移除面部结构与发际线。该版导出包含 11,901 个顶点和 23,798 个三角面，运行时通过关节名、权重及几何位置识别区域。

[sculpt_surface.py](../../scripts/sculpt_surface.py) 负责体表轮廓和关节区域，[limb_weights.py](../../scripts/limb_weights.py) 生成辅助变形权重及接触分区。[fit_joint_weights.py](../../scripts/fit_joint_weights.py) 重新分配腋窝和四肢的蒙皮权重，隔离左右脚趾，平滑踝后过渡。Blender 导出后还会烘焙抬臂和呼吸形态。运行时 [JointSurface](../engine/JointSurface.ts) 在手脚支点求解后处理肩、肘、腕、髋及膝部，向 GPU 传递局部位移和法线。[SkinFinish](../engine/SkinFinish.ts) 负责肤色和短裤。全身肌肉与骨骼按需加载，独立存放，见[解剖图谱制作与许可](../../../docs/解剖资产.md)。

开发模式直接读取 GLB。生产构建把 GLB 和两侧肩部绑定数据打包为 [SHD1](../../../docs/解剖资产.md#体表与肩部绑定)，再用 gzip 无损压缩为带内容哈希的 `.bin`。浏览器通过 DecompressionStream 解压，旧环境按需加载 fflate。静态服务直接提供这个二进制文件即可，不能把文件本身的 gzip 再声明为 HTTP Content-Encoding。构建后可在 `web/` 运行 `npm run validate:packed -- --dist dist` 核对文件、解码和变形结果。

从仓库根目录运行以下命令可以从底模重新导出。本次复测采用 Python 3.11 和 Blender 的 bpy 4.5.4 模块。

```sh
asset_dir="$(mktemp -d)"
makehuman="https://raw.githubusercontent.com/makehumancommunity/makehuman/a8bc2d54ff0ac92e78ff71431b1023eda42bf482/makehuman/data"
curl -fsSL "$makehuman/3dobjs/base.obj" -o "$asset_dir/base.obj"
curl -fsSL "$makehuman/rigs/default.mhskel" -o "$asset_dir/default.mhskel"
curl -fsSL "$makehuman/rigs/default_weights.mhw" -o "$asset_dir/default_weights.mhw"
python3.11 -m venv "$asset_dir/blender"
"$asset_dir/blender/bin/python" -m pip install bpy==4.5.4 numpy==1.26.4
"$asset_dir/blender/bin/python" -B web/scripts/build_human_glb.py \
  "$asset_dir/base.obj" "$asset_dir/default.mhskel" "$asset_dir/default_weights.mhw" \
  web/src/assets/human.glb
```

亦可用 `blender --background --factory-startup --python-exit-code 1 --python web/scripts/build_human_glb.py --` 后接相同的四个路径。在本次环境中，两次生成的 GLB 一致。换用其他 Blender 版本后，应重新检查导出格式、权重和碰撞。

| 文件 | SHA-256 |
| --- | --- |
| base.obj | `8e761e6624b8f54536409135d1636da63b32486a90d4897f84e121d144f6fb4c` |
| default.mhskel | `99f179bce0aa850b45d4191a1d0d234c5851f881c057439470ded3bddf729a24` |
| default_weights.mhw | `0f3641d651ae3d00ad6b4ccee43142edb109d3bd909d27d9e4139ef1beed8625` |
| human.glb | `3400900b3011b5f645cea2bc3fed0be5b373da24124a4e3c66829c45cb7d8438` |
