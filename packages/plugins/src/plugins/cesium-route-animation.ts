import type { CustomDataSource, Entity } from "@cesium/engine";
import type { CesiumSceneHandle } from "@geolibre/map";
import type {
  RouteAnimationSettings,
  RouteElevationConfig,
} from "./maplibre-route-animation";
import {
  type LngLat,
  measureLine,
  pointAlongLine,
  sliceLineAtDistance,
  sliceRouteAtDistance,
} from "./route-animation-geometry";

const ROUTE_ANIM_DATASOURCE_NAME = "geolibre-route-animation";
const ROUTE_ANIM_TRAIL_ID = "geolibre-route-anim-trail";
const ROUTE_ANIM_MARKER_ID = "geolibre-route-anim-marker";
const ICON_SIZE = 64;

function svgDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** An upward chevron filled with `color` and a white outline (points north). */
export function routeArrowIconUri(color: string): string {
  return svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 64 64">` +
      `<path d="M32 6 L54 56 L32 44 L10 56 Z" fill="${color}" stroke="#ffffff" stroke-width="4" stroke-linejoin="round"/>` +
      `</svg>`
  );
}

/** A filled dot in `color` with a white ring (the "point" marker). */
export function routeDotIconUri(color: string): string {
  return svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 64 64">` +
      `<circle cx="32" cy="32" r="22" fill="${color}" stroke="#ffffff" stroke-width="6"/>` +
      `</svg>`
  );
}

function requestFrame(cb: (now: number) => void): number | null {
  if (
    typeof window !== "undefined" &&
    typeof window.requestAnimationFrame === "function"
  ) {
    return window.requestAnimationFrame(cb);
  }
  if (typeof globalThis.requestAnimationFrame === "function") {
    return globalThis.requestAnimationFrame(cb);
  }
  return null;
}

function cancelFrame(id: number): void {
  if (
    typeof window !== "undefined" &&
    typeof window.cancelAnimationFrame === "function"
  ) {
    window.cancelAnimationFrame(id);
  } else if (typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(id);
  }
}

/**
 * Cesium globe engine for the Route Animation plugin (issue #3748).
 *
 * Uses a single `CustomDataSource` holding two persistent entities (a trail
 * polyline and a moving billboard marker) backed by `CallbackProperty`
 * accessors so per-frame updates incur zero entity churn at 60 fps.
 */
export class CesiumRouteAnimationEngine {
  private readonly globe: CesiumSceneHandle;
  private readonly onAdvance: (delta: number) => void;
  private readonly dataSource: CustomDataSource;
  private readonly trailEntity: Entity;
  private readonly markerEntity: Entity;

  private settings: RouteAnimationSettings;
  private coords: LngLat[] = [];
  private elevations: number[] = [];
  private elevation: RouteElevationConfig;
  private cumulative: number[] = [];
  private totalMeters = 0;

  private trailPositions: unknown[] = [];
  private markerPosition: unknown = undefined;
  private markerBearing = 0;

  private lastTrailColor = "";
  private lastClampToGround: boolean;
  private lastElevationActive: boolean;
  private lastBillboardKey = "";

  private rafId: number | null = null;
  private lastFrame: number | null = null;
  private destroyed = false;

  constructor(
    globe: CesiumSceneHandle,
    settings: RouteAnimationSettings,
    coords: LngLat[],
    elevations: number[],
    elevation: RouteElevationConfig,
    onAdvance: (delta: number) => void = () => {}
  ) {
    this.globe = globe;
    this.settings = settings;
    this.elevation = elevation;
    this.onAdvance = onAdvance;
    this.tick = this.tick.bind(this);

    const { Cesium, viewer } = globe;
    this.dataSource = new Cesium.CustomDataSource(ROUTE_ANIM_DATASOURCE_NAME);

    this.lastTrailColor = settings.color;
    this.lastClampToGround = !elevation.active;
    this.lastElevationActive = elevation.active;

    this.trailEntity = this.dataSource.entities.add({
      id: ROUTE_ANIM_TRAIL_ID,
      show: false,
      polyline: {
        positions: new Cesium.CallbackProperty(
          () => this.trailPositions,
          false
        ),
        width: 4,
        material: this.makeColorMaterial(
          this.makeTrailColor(settings.color)
        ) as never,
        clampToGround: this.lastClampToGround,
      },
    });

    const isArrow = settings.markerStyle !== "point";
    this.lastBillboardKey = `${isArrow ? "arrow" : "point"}:${settings.color}`;
    this.markerEntity = this.dataSource.entities.add({
      id: ROUTE_ANIM_MARKER_ID,
      show: false,
      position: new Cesium.CallbackProperty(
        () => this.markerPosition,
        false
      ) as never,
      billboard: {
        image: isArrow
          ? routeArrowIconUri(settings.color)
          : routeDotIconUri(settings.color),
        width: isArrow ? 34 : 18,
        height: isArrow ? 34 : 18,
        rotation: new Cesium.CallbackProperty(() => {
          if (this.settings.markerStyle !== "arrow") return 0;
          const heading = this.globe.camera?.heading ?? 0;
          return heading - (this.markerBearing * Math.PI) / 180;
        }, false),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        heightReference: this.markerHeightReference(),
        horizontalOrigin: Cesium.HorizontalOrigin?.CENTER,
        verticalOrigin: Cesium.VerticalOrigin?.CENTER,
      },
    });

    if (!viewer.isDestroyed?.()) {
      const added = viewer.dataSources?.add(this.dataSource);
      if (added && typeof (added as Promise<unknown>).then === "function") {
        void (added as Promise<unknown>)
          .then(() => {
            if (this.destroyed && !viewer.isDestroyed?.()) {
              try {
                viewer.dataSources?.remove(this.dataSource, true);
              } catch {
                // Viewer already torn down.
              }
            }
          })
          .catch(() => {});
      }
    }

    this.setRoute(coords, elevations);
  }

  /** Stable host identity (`viewer`), since `getCesiumScene()` mints a fresh handle wrapper. */
  getHost(): unknown {
    return this.globe.viewer;
  }

  /** Exposes the Cesium WebGL canvas for video export (`recordRouteAnimation`). */
  getCanvas(): HTMLCanvasElement {
    return this.globe.canvas;
  }

  /** Requests a fresh Cesium frame (used during video recording). */
  triggerRepaint(): void {
    if (!this.destroyed && !this.globe.viewer.isDestroyed?.()) {
      this.globe.requestRender();
    }
  }

  /** Replace the route the marker follows and re-render at the current progress. */
  setRoute(coords: LngLat[], elevations: number[] = []): void {
    this.coords = coords;
    this.elevations = elevations;
    const { cumulative, totalMeters } = measureLine(coords);
    this.cumulative = cumulative;
    this.totalMeters = totalMeters;
    this.render();
    if (this.totalMeters <= 0) this.pause();
    else if (this.settings.playing && this.rafId === null) this.play();
  }

  /** Adopt how the route layer is drawn (2D clamped vs 3D Z-elevation) and re-render. */
  applyElevation(elevation: RouteElevationConfig): void {
    this.elevation = elevation;
    this.render();
  }

  /** Apply full settings update (play/pause, style, follow camera, trail, color). */
  applySettings(settings: RouteAnimationSettings): void {
    const wasPlaying = this.settings.playing;
    this.settings = settings;
    this.render();
    if (settings.playing && !wasPlaying && this.totalMeters > 0) this.play();
    else if (!settings.playing && wasPlaying) this.pause();
  }

  /** Alias for {@link applySettings}. */
  updateSettings(settings: RouteAnimationSettings): void {
    this.applySettings(settings);
  }

  /** Fast per-frame path: adopt a new progress and redraw the marker/trail. */
  applyProgress(progress: number): void {
    this.settings = { ...this.settings, progress };
    this.render();
  }

  /** Draw the marker and trail at the current progress; optionally follow the camera. */
  render(): void {
    if (this.destroyed || this.globe.viewer.isDestroyed?.()) return;

    if (this.totalMeters <= 0) {
      this.trailPositions = [];
      this.markerPosition = undefined;
      this.trailEntity.show = false;
      this.markerEntity.show = false;
      this.globe.requestRender();
      return;
    }

    const distance = this.settings.progress * this.totalMeters;
    const point = pointAlongLine(
      this.coords,
      this.cumulative,
      distance,
      this.elevations
    );
    const { coord, bearing } = point;
    const { Cesium } = this.globe;

    this.markerBearing = bearing;

    if (this.elevation.active) {
      const { verticalScale, offset } = this.elevation;
      const lift = (z: number): number => z * verticalScale + offset;
      this.markerPosition = Cesium.Cartesian3.fromDegrees(
        coord[0],
        coord[1],
        lift(point.elevation)
      );
      if (this.settings.showTrail) {
        const trail = sliceRouteAtDistance(
          this.coords,
          this.cumulative,
          distance,
          this.elevations
        );
        if (trail.coords.length >= 2) {
          const flat: number[] = [];
          for (let i = 0; i < trail.coords.length; i += 1) {
            flat.push(
              trail.coords[i][0],
              trail.coords[i][1],
              lift(trail.elevations[i] ?? 0)
            );
          }
          this.trailPositions = Cesium.Cartesian3.fromDegreesArrayHeights(flat);
          this.trailEntity.show = true;
        } else {
          this.trailPositions = [];
          this.trailEntity.show = false;
        }
      } else {
        this.trailPositions = [];
        this.trailEntity.show = false;
      }
    } else {
      this.markerPosition = Cesium.Cartesian3.fromDegrees(
        coord[0],
        coord[1],
        0
      );
      if (this.settings.showTrail) {
        const slice = sliceLineAtDistance(
          this.coords,
          this.cumulative,
          distance
        );
        if (slice.length >= 2) {
          const flat: number[] = [];
          for (let i = 0; i < slice.length; i += 1) {
            flat.push(slice[i][0], slice[i][1]);
          }
          this.trailPositions = Cesium.Cartesian3.fromDegreesArray(flat);
          this.trailEntity.show = true;
        } else {
          this.trailPositions = [];
          this.trailEntity.show = false;
        }
      } else {
        this.trailPositions = [];
        this.trailEntity.show = false;
      }
    }

    this.markerEntity.show = this.settings.markerStyle !== "none";
    this.syncEntityAppearance();
    this.applyFollowCamera(coord, bearing);
    this.globe.requestRender();
  }

  play(): void {
    if (this.destroyed || this.rafId !== null || this.totalMeters <= 0) return;
    this.lastFrame = null;
    this.rafId = requestFrame(this.tick);
  }

  pause(): void {
    if (this.rafId !== null) {
      cancelFrame(this.rafId);
      this.rafId = null;
    }
    this.lastFrame = null;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pause();
    this.trailPositions = [];
    this.markerPosition = undefined;
    try {
      if (!this.globe.viewer.isDestroyed?.()) {
        this.globe.viewer.dataSources?.remove(this.dataSource, true);
        this.globe.requestRender();
      }
    } catch {
      // Viewer already destroyed.
    }
  }

  private tick(now: number): void {
    this.rafId = null;
    if (this.destroyed || !this.settings.playing || this.totalMeters <= 0)
      return;
    if (this.lastFrame !== null) {
      const elapsedSec = Math.min(0.25, (now - this.lastFrame) / 1000);
      const advanced = (elapsedSec * this.settings.speedMps) / this.totalMeters;
      this.onAdvance(advanced);
    }
    this.lastFrame = now;
    if (this.settings.playing && !this.destroyed) {
      this.rafId = requestFrame(this.tick);
    }
  }

  private syncEntityAppearance(): void {
    const polyline = this.trailEntity.polyline;
    if (polyline) {
      if (this.settings.color !== this.lastTrailColor) {
        polyline.material = this.makeColorMaterial(
          this.makeTrailColor(this.settings.color)
        ) as never;
        this.lastTrailColor = this.settings.color;
      }
      const clampToGround = !this.elevation.active;
      if (clampToGround !== this.lastClampToGround) {
        polyline.clampToGround = this.makeConstProp(clampToGround) as never;
        this.lastClampToGround = clampToGround;
      }
    }

    const billboard = this.markerEntity.billboard;
    if (billboard) {
      if (this.elevation.active !== this.lastElevationActive) {
        billboard.heightReference = this.makeConstProp(
          this.markerHeightReference()
        ) as never;
        this.lastElevationActive = this.elevation.active;
      }
      if (this.settings.markerStyle !== "none") {
        const isArrow = this.settings.markerStyle === "arrow";
        const key = `${isArrow ? "arrow" : "point"}:${this.settings.color}`;
        if (key !== this.lastBillboardKey) {
          billboard.image = this.makeConstProp(
            isArrow
              ? routeArrowIconUri(this.settings.color)
              : routeDotIconUri(this.settings.color)
          ) as never;
          const size = isArrow ? 34 : 18;
          billboard.width = this.makeConstProp(size) as never;
          billboard.height = this.makeConstProp(size) as never;
          this.lastBillboardKey = key;
        }
      }
    }
  }

  private applyFollowCamera(coord: LngLat, bearing: number): void {
    if (!this.settings.followCamera || !this.globe.setCameraView) return;
    let targetBearing = bearing;
    if (!this.settings.followRotate) {
      const heading = this.globe.camera?.heading;
      if (typeof heading === "number" && Number.isFinite(heading)) {
        targetBearing = ((((heading * 180) / Math.PI) % 360) + 360) % 360;
      } else {
        targetBearing = this.globe.readView?.().bearing ?? 0;
      }
    }
    this.globe.setCameraView({
      center: [coord[0], coord[1]],
      zoom: this.settings.followZoom,
      pitch: this.settings.followPitch,
      bearing: targetBearing,
    });
  }

  private markerHeightReference() {
    const { HeightReference } = this.globe.Cesium;
    return this.elevation.active
      ? HeightReference.NONE
      : HeightReference.CLAMP_TO_GROUND;
  }

  private makeTrailColor(hex: string): unknown {
    return this.globe.Cesium.Color.fromCssColorString(hex).withAlpha(0.85);
  }

  private makeColorMaterial(color: unknown): unknown {
    const { ColorMaterialProperty } = this.globe.Cesium;
    return ColorMaterialProperty
      ? new ColorMaterialProperty(color as never)
      : color;
  }

  private makeConstProp<T>(value: T): unknown {
    const ConstantProperty = (
      this.globe.Cesium as { ConstantProperty?: new (v: T) => unknown }
    ).ConstantProperty;
    return ConstantProperty ? new ConstantProperty(value) : value;
  }
}
