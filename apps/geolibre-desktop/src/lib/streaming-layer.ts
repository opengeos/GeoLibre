import type { GeoLibreLayer } from "@geolibre/core";

/** Whether `useStreamingLayers` runs this layer. Apart from it, as the shell asks before loading it. */
export function isStreamingLayer(layer: GeoLibreLayer): boolean {
  return layer.type === "streaming" && layer.streaming !== undefined;
}
