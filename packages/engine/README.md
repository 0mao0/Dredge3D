# @dredge3d/engine

[![npm version](https://img.shields.io/npm/v/@dredge3d/engine)](https://www.npmjs.com/package/@dredge3d/engine)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/0mao0/Dredge3D/blob/main/LICENSE)
[![Node >= 22](https://img.shields.io/badge/Node-%3E%3D22-brightgreen.svg)](https://nodejs.org)

Dredge3D 的 Web3D / 3D GIS 可视化引擎核心（基于 CesiumJS 的浏览器 ESM 库，带完整 TypeScript 类型声明）。聚焦大气散射、体积云、FFT 动态海面与水下光学等高质量三维渲染效果。

项目无关、纯前端运行：不依赖任何后端或框架，所有站点与业务数据均通过参数或 `EngineRepository` 注入。

- **GitHub 仓库与在线调试 Demo**：https://github.com/0mao0/Dredge3D
- **问题反馈与共建讨论**：https://github.com/0mao0/Dredge3D/issues

## 效果预览（引擎实机渲染）

<table>
  <tr>
    <td width="50%">
      <img src="https://raw.githubusercontent.com/0mao0/Dredge3D/main/docs/images/hero.jpg" alt="夕阳海面与大气散射" width="100%" />
    </td>
    <td width="50%">
      <img src="https://raw.githubusercontent.com/0mao0/Dredge3D/main/docs/images/underwater-seabed.jpg" alt="水下焦散与水草礁石" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="https://raw.githubusercontent.com/0mao0/Dredge3D/main/docs/images/hainan-blue.jpg" alt="海岸预设：海南天蓝清水" width="100%" />
    </td>
    <td width="50%">
      <img src="https://raw.githubusercontent.com/0mao0/Dredge3D/main/docs/images/chongming-silt.jpg" alt="海岸预设：崇明泥沙水体" width="100%" />
    </td>
  </tr>
</table>

## 特性一览

- **大气与天空**：Bruneton LUT 大气散射、体积云与多次散射近似、环境光映射、丁达尔光（God Rays）、昼夜与夕阳时刻联动。
- **FFT 动态海面**：频谱驱动海浪与法线位移、天空/环境反射、泡沫与水深着色、菲涅尔效应、潮位驱动水位。
- **水下光学与生态**：水体吸收与浑浊度散射、焦散（Caustics）、光柱、水下微粒、斯涅尔窗与全内反射、破水镜头水滴效果；内置沉水草/礁石/鱼群生态与水下专属相机交互。
- **海岸预设与沉积底质**：`COASTAL_SCENE_PRESETS` / `coastalScenePreset` 一键联动水色与浪高，`WaterLayer.setBedSediment` 调节泥沙/细砂底质。
- **多源底图**：Esri 影像、OpenStreetMap、Carto 暗色、高德影像、自定义 XYZ 模板，支持透明度/亮度/对比度/饱和度/伽马/色相与底色调节。
- **通用资产与插件机制**：支持 GLB 模型、3D Tiles、矢量图层挂载；拓扑排序图层注册表；开放的插件接口（含基于 Ed25519 的离线 License 验签工具，便于第三方扩展或商业插件分发）。

## 安装

要求：运行环境为支持 WebGL2 的现代浏览器；从源码构建时要求 Node.js >= 22。`cesium` 为 peerDependency（推荐 `1.146.0`）。

```bash
npm i @dredge3d/engine cesium
```

请确保你的应用能正确托管 Cesium 静态资源（设置 `window.CESIUM_BASE_URL`，或使用构建工具的静态资源拷贝方案）。可参考仓库内的 `apps/demo`。

## 快速上手

```ts
import { createEngine, mapLayer } from "@dredge3d/engine";

const handle = await createEngine({
  container: document.getElementById("app")!,
  scene: sceneJson,            // 场景内容（站点、相机预设、波浪焦点等），参考仓库 apps/demo/src/content/scene.json
  dikes: dikesJson.dikes,      // 可选：围堤/约束线数据
  tideTable: tideJson,         // 可选：潮位表数据
  extraCoreLayers: [mapLayer], // 可选：接入多源底图图层
});

// 图层控制
handle.layers.setVisible("clouds", true);
handle.layers.list(); // [{ id, label, domain, visible, ... }]

// 使用完毕释放资源
handle.dispose();
```

### 内置核心图层

按拓扑依赖自动排序创建：`atmosphere`（大气散射）→ `clouds`（体积云）→ `water`（FFT 海面与水下光学）。通过 `extraCoreLayers` 可追加 `mapLayer`（多源底图）、`createAssetLayerFactory(record)`（GLB / 3D Tiles / 矢量资产）或自定义 `LayerFactory`。

### 渲染参数实时调节

引擎导出结构化参数描述 `SKY_CONTROLS`、`WATER_CONTROLS`、`UNDERWATER_CONTROLS` 与图层句柄方法，方便宿主构建自己的属性面板：

```ts
import { SKY_CONTROLS, WATER_CONTROLS, type WaterLayer, type MapLayer } from "@dredge3d/engine";

const water = handle.layers.entry("water")?.layer as WaterLayer;
water.setWaterParams({ waveScale: 1.4 });

const map = handle.layers.entry("map")?.layer as MapLayer | undefined;
map?.setMapParams({ brightness: 1.1, contrast: 1.05 });
// WATER_CONTROLS / SKY_CONTROLS 提供滑杆范围、分组、联动显隐等 schema，方便生成 UI
```

更完整的实时调参示例（含参数面板、视角预设与 FPS 监控）见 GitHub 仓库的 [`apps/demo`](https://github.com/0mao0/Dredge3D/tree/main/apps/demo)。

## 常用 API 导出

- `createEngine(options)` → `EngineHandle`（`viewer`、`layers`、`ctx`、`plugins`、`diagnostics`、`dispose()`）
- `mapLayer`、`createAssetLayerFactory`、核心图层工厂（`atmosphereLayer`、`cloudsLayer`、`waterLayer`）
- 插件契约：`evaluatePlugins`、`satisfiesRange`、`DredgePlugin`、`RegisteredPlugin`
- 离线 License 验签工具：`verifyLicense`、`canonicalPayloadJson`、`encodePublicKey`、`OFFICIAL_LICENSE_PUBLIC_KEY`

## License

MIT © [0mao0](https://github.com/0mao0)
