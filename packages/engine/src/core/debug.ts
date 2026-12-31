/**
 * 调试/验收钩子的唯一挂载入口（2026-11-03 统一）。
 * 所有 window.__* 钩子都经此处注册：
 * - 保留原全局名（现有验收脚本 dike-check/fill-plan/water-dike-check 直接读 window.__viewer 等，不改名）；
 * - 同时汇总到 window.__hs 一张表里，方便盘点与将来整体开关；
 * - 本文件不 import 任何图层，钩子状态由调用方推入。
 *
 * 注：旧 window.__fill 已随砂面模块重写移除；砂面验收入口为 __sand，
 * 其注册与释放由砂模块装配层负责。
 */
type HookBag = Record<string, unknown>;

const bag: HookBag = {};

/** 注册一个调试钩子：写入 window[name]，并汇总进 window.__hs。 */
export function debugHook(name: string, value: unknown): void {
  const w = window as unknown as HookBag;
  w[name] = value;
  bag[name] = value;
  w.__hs = bag;
}

/** 只汇总、不写全局名（多字段调试面用，如 seaFftTuning 已是独立全局）。 */
export function debugNote(name: string, value: unknown): void {
  bag[name] = value;
  (window as unknown as HookBag).__hs = bag;
}

/** 仅释放指定钩子，不影响其他兼容验收入口。 */
export function debugRelease(name: string): void {
  const w = window as unknown as HookBag;
  delete bag[name];
  delete w[name];
  w.__hs = bag;
}
