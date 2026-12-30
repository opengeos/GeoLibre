import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { renderHook } from "@testing-library/react";
import { DOMParser } from "linkedom";
import i18next from "i18next";
import {
  createEmptyProject,
  parseProject,
  projectFromStore,
  serializeProject,
  type GeoLibreLayer,
} from "@geolibre/core";
import { act, useAppStore } from "./helpers/dom";

const { useLayerImport } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/useLayerImport");
const { readLocalVectorFeatures, restoreLocalFileLayers } =
  await import("../apps/geolibre-desktop/src/lib/restore-local-layers");
const { clearNotifications, useNotificationStore } =
  await import("../apps/geolibre-desktop/src/lib/notify");
const { reloadLocalFileLayer } = await import("../apps/geolibre-desktop/src/lib/local-file-watch");

const folder = (name: string, content: string) => `<Folder><name>${name}</name>${content}</Folder>`;
const placemark = (name: string, x: number) =>
  `<Placemark><name>${name}</name><Point><coordinates>${x},1</coordinates></Point></Placemark>`;
const kml = (content: string) =>
  `<kml xmlns="http://www.opengis.net/kml/2.2"><Document>${content}</Document></kml>`;
/** More placemarks than get a layer each, so their Folder becomes one layer. */
const wells = (x: number) =>
  folder("Wells", Array.from({ length: 30 }, (_, i) => placemark(`Well ${i}`, x + i)).join(""));

/** The files on disk, by path. */
const files: Record<string, string> = {
  "/data/survey.kml": kml(folder("North", wells(0)) + folder("South", wells(100))),
  "/data/photos.kml": kml(folder("Trip", placemark("Photo", 1) + placemark("Photo", 2))),
  "/data/hike.gpx": `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
    <wpt lat="1" lon="5"><name>Car park</name></wpt>
    <trk><trkseg><trkpt lat="1" lon="7"/><trkpt lat="2" lon="8"/></trkseg></trk></gpx>`,
};

const tauriWindow = window as { __TAURI_INTERNALS__?: unknown };
const originalDomParser = globalThis.DOMParser;

before(() => {
  globalThis.DOMParser = DOMParser as unknown as typeof globalThis.DOMParser;
  // The desktop shell, as far as reading a file goes.
  tauriWindow.__TAURI_INTERNALS__ = {
    invoke: async (command: string, { path }: { path: string }) => {
      const bytes = new TextEncoder().encode(files[path]);
      return command === "plugin:fs|stat" ? { size: bytes.length } : bytes;
    },
  };
});

after(() => {
  globalThis.DOMParser = originalDomParser;
  delete tauriWindow.__TAURI_INTERNALS__;
});

const layers = () => useAppStore.getState().layers;

/** Each layer's name and the coordinates of its first feature. */
const contents = (of: GeoLibreLayer[] = layers()) =>
  of.map(({ name, geojson }) => {
    const geometry = geojson?.features[0]?.geometry;
    return [name, geometry && "coordinates" in geometry ? geometry.coordinates : null];
  });

/** Import a file from its path, as the desktop app does. */
async function importFile(path: string) {
  const { result } = renderHook(() =>
    useLayerImport({
      mapControllerRef: { current: null },
      setDropError: () => {},
      setDropMessage: () => {},
      setCrsWarning: () => {},
      t: ((key: string) => key) as never,
    }),
  );
  let error: string | null = null;
  await act(async () => {
    error = await result.current.addFilePath(path);
  });
  assert.equal(error, null);
}

/** Save the project with references to its files, and open it again. */
async function saveAndReopen() {
  const state = useAppStore.getState();
  const project = projectFromStore({
    ...state,
    layers: state.layers.map((layer) => ({
      ...layer,
      metadata: { ...layer.metadata, localFileReloadable: true },
    })),
  });
  state.loadProject(parseProject(serializeProject(project)));
  assert.ok(layers().every((layer) => !layer.geojson));
  await restoreLocalFileLayers();
}

describe("a layer of a multi-layer file", () => {
  beforeEach(() => {
    useAppStore.getState().loadProject(createEmptyProject());
  });

  for (const path of Object.keys(files)) {
    it(`gets its own features back from ${path}`, async () => {
      await importFile(path);
      const imported = contents();
      assert.equal(new Set(imported.map(([, first]) => JSON.stringify(first))).size, 2);

      await saveAndReopen();
      assert.deepEqual(contents(), imported);
    });
  }

  it("gets its own features back after it was renamed", async () => {
    await importFile("/data/hike.gpx");
    const track = layers().find((layer) => layer.name === "hike Tracks");
    assert.ok(track);
    useAppStore.getState().updateLayer(track.id, { name: "Morning walk" });
    const renamed = contents();

    await saveAndReopen();
    assert.deepEqual(contents(), renamed);
    const reopened = layers().find((layer) => layer.name === "Morning walk");
    assert.ok(reopened);
    const { geojson } = await reloadLocalFileLayer(reopened, i18next.t);
    assert.deepEqual(geojson, reopened.geojson);
  });

  it("gets its own features back after another program edited the file", async () => {
    const path = "/data/dated.kml";
    const photo = (x: number, time = "") =>
      placemark("Photo", x).replace("<Point>", `${time}<Point>`);
    const span = (end: number) =>
      `<TimeSpan><begin>2025-01-01</begin><end>2025-01-0${end}</end></TimeSpan>`;
    const stamp = "<TimeStamp><when>2025-02-01</when></TimeStamp>";

    // Two that start together and one with no time, reordered; then the file
    // loses its only other start time, so it is no longer an animation.
    const trip = [photo(1, span(2)), photo(2, span(3)), photo(3), photo(4, stamp)];
    files[path] = kml(folder("Trip", trip.join("")));
    await importFile(path);
    const imported = contents();
    files[path] = kml(folder("Trip", [...trip].reverse().join("")));
    await saveAndReopen();
    assert.deepEqual(contents(), imported);

    const untimed = layers().find((_, index) => imported[index][1]?.[0] === 3);
    assert.ok(untimed);
    files[path] = kml(folder("Trip", trip.slice(0, 3).join("")));
    const { geojson } = await reloadLocalFileLayer(untimed, i18next.t);
    assert.deepEqual(geojson, untimed.geojson);
  });

  it("does not reload from another layer of its name when its folder is gone", async () => {
    const path = "/data/moved.kml";
    const roads = wells(50).replace("Wells", "Roads");
    files[path] = kml(folder("North", wells(0)) + folder("South", wells(100)));
    await importFile(path);
    const south = layers().find((_, index) => contents()[index][1]?.[0] === 100);
    assert.equal(south?.name, "Wells");

    // Two layers have its name, and neither is in its folder.
    files[path] = kml(folder("Up", wells(0)) + folder("Down", wells(100)) + roads);
    await assert.rejects(reloadLocalFileLayer(south, i18next.t), /Could not match "Wells"/);
    // A reopened layer has no features to keep, so it still gets one of its name.
    await saveAndReopen();
    assert.deepEqual(
      contents().map(([, first]) => first?.[0]),
      [100, 100],
    );

    // With one of that name left, the folder may be renamed.
    files[path] = kml(folder("Down", wells(100)) + roads);
    const { geojson } = await reloadLocalFileLayer(south, i18next.t);
    assert.deepEqual(geojson, south.geojson);
  });

  it("is found by its name in a project saved without keys", async () => {
    await importFile("/data/hike.gpx");
    const imported = contents();
    for (const { id, metadata } of layers()) {
      assert.ok(metadata.sourceEntry);
      useAppStore.getState().updateLayer(id, { metadata: { ...metadata, sourceEntry: undefined } });
    }
    await saveAndReopen();
    assert.ok(layers().every((layer) => !layer.metadata.sourceEntry));
    assert.deepEqual(contents(), imported);
  });

  it("tells placemarks of one name apart by their id", async () => {
    const path = "/data/ids.kml";
    const photo = (id: string, x: number, day: number) =>
      placemark("Photo", x)
        .replace("<Placemark>", `<Placemark id="${id}">`)
        .replace("<Point>", `<TimeStamp><when>2025-01-0${day}</when></TimeStamp><Point>`);
    files[path] = kml(folder("Trip", photo("p1", 1, 1) + photo("p2", 2, 2) + placemark("Camp", 3)));
    await importFile(path);
    const camp = layers().find((layer) => layer.name === "Camp");
    assert.ok(camp);
    useAppStore.getState().updateLayer(camp.id, { name: "First night" });
    const imported = contents();
    assert.ok(layers().every(({ geojson }) => geojson && !("id" in geojson.features[0])));

    // Reordered, with every time corrected by a day. The one with a name of its
    // own does not depend on its id.
    const moved = placemark("Camp", 3).replace("<Placemark>", '<Placemark id="new">');
    files[path] = kml(folder("Trip", moved + photo("p2", 2, 3) + photo("p1", 1, 2)));
    await saveAndReopen();
    assert.deepEqual(contents(), imported);
  });

  it("tells placemarks of one name apart by their time where an id repeats", async () => {
    const path = "/data/repeated-ids.kml";
    const photo = (day: number) =>
      placemark("Photo", day)
        .replace("<Placemark>", '<Placemark id="p">')
        .replace("<Point>", `<TimeStamp><when>2025-01-0${day}</when></TimeStamp><Point>`);
    files[path] = kml(folder("Trip", photo(1) + photo(2)));
    await importFile(path);
    const imported = contents();

    files[path] = kml(folder("Trip", photo(2) + photo(1)));
    await saveAndReopen();
    assert.deepEqual(contents(), imported);
  });

  const track = '<trk><trkseg><trkpt lat="1" lon="7"/><trkpt lat="2" lon="8"/></trkseg></trk>';
  const gpx = (content: string) =>
    `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">${content}</gpx>`;

  it("does not reload from the only layer left when that is another one", async () => {
    const path = "/data/shrunk.gpx";
    files[path] = gpx(`<wpt lat="1" lon="5"/>${track}`);
    await importFile(path);
    const waypoints = layers().find((layer) => layer.name === "shrunk Waypoints");
    const tracks = layers().find((layer) => layer.name === "shrunk Tracks");
    assert.ok(waypoints && tracks);

    files[path] = gpx(track);
    await assert.rejects(reloadLocalFileLayer(waypoints, i18next.t), /Could not match "shrunk Way/);
    // The layer that is left is found, also under another name.
    const renamed = { ...tracks, name: "Morning walk" };
    const { geojson } = await reloadLocalFileLayer(renamed, i18next.t);
    assert.deepEqual(geojson, tracks.geojson);

    // Reopened, it has no features to keep: it gets the tracks, and says so.
    clearNotifications();
    await saveAndReopen();
    assert.deepEqual(
      useNotificationStore.getState().notifications.map(({ message }) => message),
      [
        "/data/shrunk.gpx has changed, so shrunk Waypoints may show the features of another layer in it.",
      ],
    );
  });

  it("does not reload a KML folder from the loose placemarks left in the file", async () => {
    const path = "/data/loose.kml";
    const many = Array.from({ length: 60 }, (_, i) => placemark(`Well ${i}`, i)).join("");
    files[path] = kml(folder("Wells", many) + placemark("Camp", 90));
    await importFile(path);
    const folderLayer = layers().find((layer) => layer.name === "Wells");
    const loose = layers().find((layer) => layer.name !== "Wells");
    assert.ok(folderLayer && loose);

    files[path] = kml(placemark("Camp", 90));
    await assert.rejects(reloadLocalFileLayer(folderLayer, i18next.t), /Could not match "Wells"/);
    const { geojson } = await reloadLocalFileLayer(loose, i18next.t);
    assert.equal(geojson.features.length, 1);
  });

  it("does not say that a file changed when it is read for an import", async () => {
    clearNotifications();
    const layer = { id: "roads", name: "Roads", metadata: {} };
    const features = await readLocalVectorFeatures("/data/hike.gpx", [layer]);
    assert.ok(features?.get("roads"));
    assert.deepEqual(useNotificationStore.getState().notifications, []);
  });

  it("does not warn about a layer that was removed while its file was read", async () => {
    const path = "/data/removed.gpx";
    files[path] = gpx(`<wpt lat="1" lon="5"/>${track}`);
    await importFile(path);
    files[path] = gpx(track);
    clearNotifications();
    const reopened = saveAndReopen();
    const waypoints = layers().find((layer) => layer.name === "removed Waypoints");
    assert.ok(waypoints);
    useAppStore.getState().removeLayer(waypoints.id);
    await reopened;
    assert.equal(layers().length, 1);
    assert.deepEqual(useNotificationStore.getState().notifications, []);
  });

  it("finds loose untimed placemarks once the timed ones are gone", async () => {
    const path = "/data/frames.kml";
    const frame = (day: number) =>
      placemark("Frame", day).replace(
        "<Point>",
        `<TimeStamp><when>2025-01-0${day}</when></TimeStamp><Point>`,
      );
    files[path] = kml(placemark("Camp", 90) + frame(1) + frame(2));
    await importFile(path);
    const camp = layers().find((_, index) => contents()[index][1]?.[0] === 90);
    assert.ok(camp);
    files[path] = kml(placemark("Camp", 90));
    const { geojson } = await reloadLocalFileLayer(camp, i18next.t);
    assert.equal(geojson.features.length, 1);
  });

  it("finds a renamed placemark by its id once the other of its name is gone", async () => {
    const path = "/data/one-id.kml";
    const photo = (id: string, x: number) =>
      placemark("Photo", x).replace("<Placemark>", `<Placemark id="${id}">`);
    files[path] = kml(folder("Trip", photo("p1", 1) + photo("p2", 2)));
    await importFile(path);
    const [first, second] = [1, 2].map((x) =>
      layers().find((_, index) => contents()[index][1]?.[0] === x),
    );
    assert.ok(first && second);
    files[path] = kml(folder("Trip", photo("p1", 1)));
    const { geojson } = await reloadLocalFileLayer({ ...first, name: "Morning" }, i18next.t);
    assert.deepEqual(geojson, first.geojson);
    await assert.rejects(
      reloadLocalFileLayer({ ...second, name: "Evening" }, i18next.t),
      /Could not match "Evening"/,
    );
  });

  for (const [kind, time] of [
    ["no time", ""],
    ["the same time", "<TimeStamp><when>2025-01-01</when></TimeStamp>"],
  ]) {
    it(`does not reload a placemark from another of its name with ${kind}`, async () => {
      const path = "/data/counted.kml";
      const photo = (x: number) => placemark("Photo", x).replace("<Point>", `${time}<Point>`);
      files[path] = kml(folder("Trip", photo(1) + photo(2)));
      await importFile(path);
      const first = layers().find((_, index) => contents()[index][1]?.[0] === 1);
      assert.ok(first);
      files[path] = kml(folder("Trip", photo(2)));
      for (const name of ["Photo", "Morning"]) {
        await assert.rejects(
          reloadLocalFileLayer({ ...first, name }, i18next.t),
          new RegExp(`Could not match "${name}"`),
        );
      }
    });
  }

  it("reloads a file imported as one layer whatever that holds now", async () => {
    const path = "/data/single.gpx";
    files[path] = gpx(track);
    await importFile(path);
    const [only] = layers();
    assert.ok(only);
    assert.equal(only.metadata.sourceEntry, undefined);
    files[path] = gpx(`<wpt lat="1" lon="5"/>`);
    const { featureCount } = await reloadLocalFileLayer(only, i18next.t);
    assert.equal(featureCount, 1);
  });
});
