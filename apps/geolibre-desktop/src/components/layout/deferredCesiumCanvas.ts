import { loadCesiumCanvas } from "@geolibre/map";
import { deferredComponent } from "../common/deferred-component";

/** The globe canvas itself, shared between the primary host and grid panes. */
export const DeferredCesiumCanvas = deferredComponent(() =>
  loadCesiumCanvas().then((module) => module.CesiumCanvas),
);
