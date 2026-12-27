import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { setActiveEllipsoidId } from "@geolibre/core";
import { runRasterTool, setSidecarFetch } from "../packages/processing/src/sidecar-client";

/** The body of the request that a slope run sends to the sidecar. */
async function slopeRequest(): Promise<unknown> {
  let body: unknown;
  setSidecarFetch(async (_input, init) => {
    body = JSON.parse(String(init?.body));
    return new Response("{}", { status: 200 });
  });
  await runRasterTool({
    tool_id: "slope",
    input_path: "/data/dem.tif",
    output_path: "/data/slope.tif",
    parameters: { units: "degrees" },
  });
  return body;
}

describe("sidecar raster tools", () => {
  afterEach(() => {
    setSidecarFetch(null);
    setActiveEllipsoidId("earth");
  });

  it("sends the radii of the project's body", async () => {
    const request = {
      tool_id: "slope",
      input_path: "/data/dem.tif",
      output_path: "/data/slope.tif",
      parameters: { units: "degrees" },
    };
    assert.deepEqual(await slopeRequest(), request);
    setActiveEllipsoidId("moon");
    assert.deepEqual(await slopeRequest(), {
      ...request,
      parameters: {
        units: "degrees",
        body_semi_major_axis_m: 1737400,
        body_mean_radius_m: 1737400,
      },
    });
  });
});
