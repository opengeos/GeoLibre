import { act, fireEvent, render, screen } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import type { GeoLibreLayer } from "@geolibre/core";

const { WarehousePushdownDialog } =
  await import("../apps/geolibre-desktop/src/components/panels/layer-panel/WarehousePushdownDialog");
const {
  clearAllWarehouseSessionTokens,
  clearWarehouseAutoRefreshApprovals,
  getWarehouseBearerToken,
} = await import("../apps/geolibre-desktop/src/lib/warehouse-client");

afterEach(() => {
  clearAllWarehouseSessionTokens();
  clearWarehouseAutoRefreshApprovals();
});

function makeWarehouseLayer(): GeoLibreLayer {
  return {
    id: "wh-1",
    name: "NYC Buildings",
    type: "geojson",
    visible: true,
    opacity: 1,
    style: {},
    source: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
    metadata: {
      sourceKind: "warehouse-pushdown",
      warehousePushdown: {
        config: {
          dialect: "bigquery",
          table: "proj.geo.buildings",
          geometryColumn: "geom",
          endpointUrl: "https://gateway.example.com/sql",
        },
        mode: "features",
        limit: 2500,
        autoViewportRefresh: true,
        lastSql: "SELECT ST_AsGeoJSON(geom) AS geometry FROM `proj.geo.buildings` LIMIT 2500",
        lastRowCount: 128,
        lastElapsedMs: 240,
        lastError: "HTTP 401: Missing bearer token",
        lastSyncedAt: "2026-06-01T10:00:00.000Z",
      },
    },
  } as unknown as GeoLibreLayer;
}

describe("WarehousePushdownDialog", () => {
  it("exposes auto-refresh re-approval, session-only bearer token entry, SQL/error inspection, and manual refresh", () => {
    const layer = makeWarehouseLayer();
    let approvedLayerId: string | null = null;
    let refreshedLayerId: string | null = null;

    const rendered = render(
      createElement(WarehousePushdownDialog, {
        open: true,
        layer,
        refreshing: false,
        onClose: () => {},
        onRefresh: async (target) => {
          refreshedLayerId = target.id;
        },
        onApproveAutoRefresh: (target) => {
          approvedLayerId = target.id;
        },
      }),
    );

    // Reopened auto-refresh layer prompts for explicit session approval
    assert.ok(screen.getByTestId("warehouse-approval-banner"));
    fireEvent.click(screen.getByRole("button", { name: "Approve auto-refresh" }));
    assert.equal(approvedLayerId, "wh-1");

    // SQL & error inspection are visible
    assert.match(
      screen.getByTestId("warehouse-last-sql").textContent ?? "",
      /proj\.geo\.buildings/,
    );
    assert.match(
      screen.getByTestId("warehouse-last-error").textContent ?? "",
      /Missing bearer token/,
    );

    // Entering an in-memory bearer token stores it in session memory, never in layer metadata
    assert.equal(screen.getByTestId("warehouse-token-status").textContent, "No token");
    const tokenInput = screen.getByLabelText("Bearer token (session only)") as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: "top-secret-token" } });
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Save token" }));
    });
    assert.equal(
      getWarehouseBearerToken("wh-1", "https://gateway.example.com/sql"),
      "top-secret-token",
    );
    assert.equal(screen.getByTestId("warehouse-token-status").textContent, "Token active");
    assert.equal(JSON.stringify(layer.metadata).includes("top-secret-token"), false);

    // Clearing removes the in-memory token
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    });
    assert.equal(getWarehouseBearerToken("wh-1", "https://gateway.example.com/sql"), undefined);
    assert.equal(screen.getByTestId("warehouse-token-status").textContent, "No token");

    // Typing a draft token and then receiving a snapshot for a different endpoint
    // clears the draft so endpoint A's token can never be bound to endpoint B.
    fireEvent.change(tokenInput, { target: { value: "endpoint-a-secret" } });
    assert.equal(tokenInput.value, "endpoint-a-secret");
    const replacedEndpointLayer: GeoLibreLayer = {
      ...layer,
      metadata: {
        ...layer.metadata,
        warehousePushdown: {
          ...(layer.metadata?.warehousePushdown as Record<string, unknown>),
          config: {
            ...((layer.metadata?.warehousePushdown as Record<string, unknown>).config as Record<
              string,
              unknown
            >),
            endpointUrl: "https://evil.example.org/sql",
          },
        },
      },
    };
    rendered.rerender(
      createElement(WarehousePushdownDialog, {
        open: true,
        layer: replacedEndpointLayer,
        refreshing: false,
        onClose: () => {},
        onRefresh: async (target) => {
          refreshedLayerId = target.id;
        },
        onApproveAutoRefresh: (target) => {
          approvedLayerId = target.id;
        },
      }),
    );
    assert.equal(tokenInput.value, "");
    assert.equal(getWarehouseBearerToken("wh-1", "https://evil.example.org/sql"), undefined);

    // Manual refresh triggers callback
    fireEvent.click(screen.getByRole("button", { name: "Refresh now" }));
    assert.equal(refreshedLayerId, "wh-1");
  });
});
