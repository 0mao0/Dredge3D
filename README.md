# Dredge3D

[![CI](https://github.com/0mao0/Dredge3D/actions/workflows/ci.yml/badge.svg)](https://github.com/0mao0/Dredge3D/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@dredge3d/engine)](https://www.npmjs.com/package/@dredge3d/engine)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 22](https://img.shields.io/badge/Node-%3E%3D22-brightgreen.svg)](https://nodejs.org)

基于 CesiumJS 的高端 Web3D / 3D GIS 可视化引擎核心，聚焦大气、云层、FFT 动态海面与水下光学等高质量三维渲染效果。

本仓库开源 **引擎核心 `@dredge3d/engine`** 与 **可视化调试示例 `apps/demo`**。欢迎社区一起打磨三维渲染效果、提交 Issue 与 Pull Request。

![Dredge3D 海面与作业船渲染实拍](docs/images/hero.png)

## 核心特性

- **大气与天空**：大气散射（Bruneton LUT）、体积云与多次散射近似、环境光映射、丁达尔光（God Rays）、昼夜与夕阳联动。
- **FFT 动态海面**：频谱驱动海浪、法线烘焙与位移、天空/环境反射、泡沫、水深与菲涅尔效应、潮位驱动水位。
- **水下光学**：吸收与散射、水体浑浊度、焦散（Caustics）、光柱、水下微粒、斯涅尔窗与全内反射、破水镜头水滴效果。
- **多源底图与真实地形**：支持 Esri 影像、OpenStreetMap、Carto 暗色、高德影像与自定义 XYZ 模板；支持透明度、亮度、对比度、饱和度、伽马、色相与底色调整；支持 ArcGIS World Elevation 3D 地形。
- **通用资产图层**：内置 `createAssetLayerFactory` 支持 GLB 模型、3D Tiles 与矢量要素图层，demo 内置作业船模型示例（含显隐开关与专用机位）。
- **图层与插件机制**：拓扑排序图层注册表、结构化参数面板 schema、开放的插件接口（含基于 Ed25519 的离线 License 验签工具，便于第三方开发者扩展或分发商业插件）。
- **纯前端库，项目无关**：`@dredge3d/engine` 不依赖 Vue/React/Node 后端，所有业务数据通过 `EngineRepository` 或 `createEngine` 参数注入。

## 作为库使用

```bash
npm i @dredge3d/engine cesium
```

```ts
import { createEngine, mapLayer } from "@dredge3d/engine";

const handle = await createEngine({
  container: document.getElementById("app")!,
  scene: sceneJson,            // 场景内容（站点、相机预设、波浪焦点等）
  dikes: dikesJson.dikes,      // 可选：围堤/约束线数据
  tideTable: tideJson,         // 可选：潮位表数据
  extraCoreLayers: [mapLayer], // 可选：接入多源底图图层
});

handle.layers.setVisible("clouds", true);
// 使用完毕后释放资源：
// handle.dispose();
```

完整 API 与参数说明见 [packages/engine/README.md](packages/engine/README.md) 或 npm 包页面 [@dredge3d/engine](https://www.npmjs.com/package/@dredge3d/engine)。

## 本地运行调试 Demo

要求：**Node.js >= 22**，支持 WebGL2 的浏览器。

```bash
git clone https://github.com/0mao0/Dredge3D.git
cd Dredge3D
npm install
npm run dev
```

启动后打开 **http://127.0.0.1:5191**：

![Dredge3D Demo 调试界面](docs/images/demo-ui.png)

- **右侧参数面板**：折叠卡片式实时调节时刻、云层、大气、水上（波浪/水色/泡沫等）、水下光学、底图与底图着色参数；卡头复选框直接控制图层显隐（初始均默认勾选）。「作业船」卡片可切换船舶显隐或一键飞往作业船。
- **底部视角栏**：一键飞往预设机位，包含示例海域海面/水线/水下/海底、「船舶」专用机位，以及 4 个公开自然景观机位（山区/沙滩/海边/海上，演示公开在线地形与水面融合效果）。
- **左下角相机面板**：实时显示当前相机经纬度、高度、航向、俯仰、翻滚六参数，点击「复制」直接拷贝 JSON。
- **左上角 stats.js**：实时显示 FPS 与帧率柱状图（点击面板可切换 FPS / MS 帧耗时），调参时直观观察性能开销。

> **网络说明**：demo 默认使用合成海域与合成潮位数据，**不需要任何后端服务**。卫星影像与全球地形来自公开在线服务（Esri、OSM 等），加载这些在线瓦片需要网络连接；无网络环境下可取消「底图」勾选查看水面与天空效果。

## 仓库结构

```text
packages/engine     @dredge3d/engine  引擎核心（浏览器 ESM + TypeScript 类型声明）
apps/demo           @dredge3d/demo    Vite 演示宿主与实时参数调试面板（仅依赖 engine、cesium、stats.js）
scripts/            dep-scan.mjs      架构边界检查（引擎不得依赖插件/UI/Node 内置模块等）
.github/workflows   ci.yml            GitHub Actions 持续集成（Node 22 / 24 自动运行全量门禁）
```

## 常用命令

```bash
npm run dev               # 启动 demo 开发服务器（127.0.0.1:5191）
npm run preview           # 预览构建后的 demo 产物
npm run typecheck         # TypeScript 类型检查
npm run test              # 运行引擎单元测试（Vitest）
npm run build             # 构建引擎 dist 与 demo 产物
npm run gate:dep-scan     # 架构依赖边界检查
npm run gate              # 一键全量门禁：typecheck + dep-scan + test + build
npm run verify:visual     # 多机位自动截图与视觉报告（需本机安装 Chrome 与 playwright-core）
```

## 参与共建（欢迎一起打磨三维效果）

当前最希望社区一起改进的方向：

1. **海面与水体**：波谱/法线细节、泡沫与海岸线交互、焦散形态、水色预设、水下能见度与散射真实感。
2. **天空与光照**：体积云形态与光照、大气散射色温、环境反射一致性、夕阳/夜景氛围。
3. **地形与底图融合**：跨海域/跨地形重锚、水陆交界过渡、不同底图风格下的水体色彩协调。
4. **性能与画质分档**：移动设备与核显适配、不同 `renderQuality` 档位下的效果与帧率平衡。

提交 Issue / PR 须知：

- 提交 PR 前请运行 `npm run gate` 并确保全部通过（GitHub Actions CI 也会自动对 PR 运行该门禁）。
- 涉及视觉效果的改动，建议在 PR 描述中附上 **修改前后同机位对比截图**（或运行 `npm run verify:visual` 的结果），并注明测试显卡与浏览器环境。
- 引擎核心请保持「数据由外部注入」原则，不要硬编码私有服务地址、内部路径或特定项目标识；请勿直接修改 `apps/demo` 对 `@dredge3d/engine` 的源码别名机制（保证克隆后免预编译即可调试引擎源码）。

## 许可与第三方声明

- 本仓库自研代码采用 **MIT License**（见根目录 [LICENSE](LICENSE) 与 [packages/engine/LICENSE](packages/engine/LICENSE)）。
- `apps/demo/public/cesium` 内的静态运行时资源来自 **CesiumJS**（Apache-2.0 License），其许可见该目录下的 `LICENSE.md`。
- `apps/demo` 使用 [stats.js](https://github.com/mrdoob/stats.js)（MIT License）展示实时帧率。
- 演示模型 `apps/demo/public/models/vessel-dredger.glb` 的著作权归原作者/权利人所有，仅用于引擎示例演示，**不包含在本仓库 MIT 代码许可范围内**。
- 在线底图与地形瓦片数据版权归各自服务提供方所有，商用部署请自行确认对应服务的条款。
