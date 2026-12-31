/**
 * Dredge3D plugin contract.
 *
 * A plugin is an independent npm package that contributes layers, studio
 * panels, commands and content namespaces to the engine. Commercial plugins
 * declare `commercial: { sku, requiresLicense: true }` and are only enabled
 * when a valid offline license covering their sku is supplied to the engine.
 */
import type { LayerFactory } from "../core/layer";

export interface PluginCommercial {
  /** SKU that must be present in the signed license. */
  sku: string;
  requiresLicense: true;
  /** Optional features that must also be present in `license.payload.features`. */
  features?: string[];
}

/** Studio side panel contributed by a plugin. The studio provides the host element. */
export interface StudioPanelContribution {
  id: string;
  title: string;
  /** Logical slot, e.g. "right" (default). Studios may choose how to lay slots out. */
  slot?: string;
  mount(container: HTMLElement, api: unknown): void | (() => void);
}

/** Command contributed by a plugin (studio command palette / toolbar). */
export interface CommandContribution {
  id: string;
  title: string;
  run(payload?: unknown): unknown;
}

export interface DredgePlugin {
  id: string;
  version: string;
  /** semver range of compatible engine versions, e.g. "^0.1.0" or ">=0.1.0 <1.0.0". */
  engineRange: string;
  description?: string;
  layers?: LayerFactory[];
  /** Reserved for future DI services; not interpreted in v1. */
  services?: unknown[];
  panels?: StudioPanelContribution[];
  commands?: CommandContribution[];
  /** Namespaces this plugin adds to project content (reserved, e.g. "sand"). */
  content?: string[];
  commercial?: PluginCommercial;
}

export type PluginDiagnosticCode =
  | "PLUGIN_UNLICENSED"
  | "PLUGIN_INCOMPATIBLE_ENGINE"
  | "PLUGIN_INVALID";

export interface PluginDiagnostic {
  code: PluginDiagnosticCode;
  pluginId: string;
  message: string;
}

/** A validated, license-cleared plugin with normalized contribution lists. */
export interface RegisteredPlugin {
  readonly plugin: DredgePlugin;
  readonly layers: readonly LayerFactory[];
  readonly panels: readonly StudioPanelContribution[];
  readonly commands: readonly CommandContribution[];
  readonly content: readonly string[];
}

export interface EvaluatePluginsOptions {
  plugins: readonly DredgePlugin[];
  /** Engine version the plugins are checked against. Defaults to ENGINE_VERSION. */
  engineVersion?: string;
  /** Parsed license file JSON (see license.ts). */
  license?: unknown;
  /** Base64url raw Ed25519 public key. Defaults to OFFICIAL_LICENSE_PUBLIC_KEY. */
  licensePublicKey?: string;
  now?: Date;
}

export interface PluginEvaluation {
  enabled: RegisteredPlugin[];
  diagnostics: PluginDiagnostic[];
}
