declare module "@turf/jsts" {
  import type { Geometry } from "geojson";

  interface JstsGeometry {}

  class GeoJSONReader {
    read(geojson: Geometry): JstsGeometry;
  }

  class GeoJSONWriter {
    write(geometry: JstsGeometry): Geometry;
  }

  const BufferOp: {
    bufferOp(geometry: JstsGeometry, distance: number, quadrantSegments?: number): JstsGeometry;
  };

  const jsts: {
    BufferOp: typeof BufferOp;
    GeoJSONReader: typeof GeoJSONReader;
    GeoJSONWriter: typeof GeoJSONWriter;
  };

  export default jsts;
}
