# 解剖图谱来源与许可

本目录的 skeleton.bin、skeleton-mobile.bin、muscle.bin、muscle-mobile.bin 是经过筛选、配准、减面、组织分区、共用接触面重建、四面体绑定、重新着色、分级、部件标注和压缩的衍生模型。四个文件均按 [知识共享署名-相同方式共享 4.0 国际许可协议](https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hans)（CC BY-SA 4.0）提供。转载或继续改编这些文件时，请保留署名、出处和许可链接，说明修改，并按相同许可分享改编模型。

## Z-Anatomy

使用 [Z-Anatomy 的 Blender 图谱](https://github.com/Z-Anatomy/Models-of-human-anatomy#attributions) 中的肌肉、肌腱和骨骼配准参考。按项目要求保留下列署名。

- BodyParts3D - The Database Center for Life Science - CC-BY-SA 2.1 Japan
- Z-Anatomy - The libre 3D atlas of anatomy - CC-BY-SA 4.0

Z-Anatomy 图谱设计、三维模型及解剖工作由 Gauthier Kervyn 等贡献者完成。该项目的[许可与贡献者名单](https://github.com/Z-Anatomy/Models-of-human-anatomy#license)涵盖原图谱。这里未采用原图谱的脑、内耳、肾脏、颅神经、定义文本或插件。

## BodyParts3D

骨骼网格直接取自 [BodyParts3D 4.0 PART-OF](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/download.html)。

BodyParts3D, © The Database Center for Life Science licensed under CC Attribution 4.0 International

DBCLS 的[当前许可](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/lic.html)为 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。上方的 2.1 Japan 字样是 Z-Anatomy 要求保留的历史署名。DBCLS 已[澄清旧 OBJ 文件头的许可信息](https://dbarchive.biosciencedbc.jp/update_histories/180)。

图谱仅用于辅助理解拉伸动作。网格经简化和动态形变，关节相对位置、肌肉长度和颜色不能作为医学测量值。上述许可仅指此目录列出的模型文件。


## 共享求解器

2026-12-16 将肩臂、腋下和髋膝轮廓修形扩展到 40 个动作。按新的体表位置、三档呼吸状态和实际跟练回程重新拟合桌面与移动图谱。对跨越体表或发生局部自交的组织面片沿变形单元边界细分，保留全部部件。随源码分发的 cuts-5.1.npz 与 cuts-6.7.npz 记录局部顶点修正和细分结果，与上述衍生模型按相同的 CC BY-SA 4.0 条款分享。

2026-12-15 针对胸大肌两种支撑姿势再次细分桌面与移动图谱的组织接触面，保留全部部件及共享求解器。此前版本重新拟合了肩带与上臂的组织分区、细分了两档接触面，并在骨骼模式下加入关节面配准。cage.bin、制作输入 bind.npz 和 component-cuts.npz 中从图谱提取的组织分区与采样数据与上方衍生模型按相同的 CC BY-SA 4.0 条款分享。

cage.bin 还包含从 [MakeHuman CC0 体表](../../src/assets/README.md) 生成的四面体、系数和本项目的 WebAssembly 求解程序。程序源码见 [solve.c](../../scripts/anatomy/cage/solve.c)，采用[项目 MIT 许可](../../../LICENSE)。TetGen、libigl、SciPy、NumPy、PyMetis 和 Zig 用于离线构建。浏览器端使用的 Three.js 与 fflate 许可见 [第三方许可](../THIRD-PARTY.txt)。
