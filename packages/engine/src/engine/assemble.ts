import type { LayerFactory } from "../core/layer";
import { resolveLayerOrder } from "../core/layerOrder";
import type { RegisteredPlugin } from "./types";

/**
 * Merge core layers with layers contributed by enabled plugins and order the
 * whole set by declared service dependencies (requires/provides).
 * Throws on duplicate layer ids, missing service providers or cycles.
 */
export function assembleLayers(
  coreLayers: readonly LayerFactory[],
  enabled: readonly RegisteredPlugin[],
): LayerFactory[] {
  const contributed = enabled.flatMap((registered) => registered.layers);
  return resolveLayerOrder([...coreLayers, ...contributed]);
}
