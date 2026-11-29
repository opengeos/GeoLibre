"""Build a synthetic Metrorex train timeline from local GTFS route geometry."""

from __future__ import annotations

import argparse
import math
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zipfile import BadZipFile

from bucharest_metro import ATTRIBUTION, FEED_URL, build_metro_project, read_metro

from geolibre import authoring, project

START = datetime(2026, 1, 1, 8, tzinfo=UTC)
SIMULATED_SPEED = 11  # metres per simulated second
DEPARTURE_GAP = 30  # synthetic seconds between example departures


def _iso(time):
    return time.isoformat().replace("+00:00", "Z")


def _distance(left, right):
    """Haversine distance in metres between two [lon, lat] coordinates."""
    lon_a, lat_a = map(math.radians, left)
    lon_b, lat_b = map(math.radians, right)
    hav = math.sin((lat_b - lat_a) / 2) ** 2 + (
        math.cos(lat_a) * math.cos(lat_b) * math.sin((lon_b - lon_a) / 2) ** 2
    )
    return 12_742_000 * math.asin(math.sqrt(min(1, hav)))


def make_simulation(routes, route_shapes):
    """Give every distinct GTFS route shape a fictional, constant-speed run."""
    trains = []
    latest = START
    for route_id, shapes in sorted(
        route_shapes.items(), key=lambda item: (routes[item[0]]["route_short_name"], item[0])
    ):
        line = routes[route_id]["route_short_name"]
        for shape_id, points in shapes:
            if len(points) < 2:
                continue
            lon, lat = points[0]
            positions = [0, lon, lat, 0]
            seconds = 0.0
            previous = points[0]
            for point in points[1:]:
                distance = _distance(previous, point)
                if distance <= 0:
                    continue
                seconds += distance / SIMULATED_SPEED
                # Keep sample times ordered even when the source has very short segments.
                sampled_at = max(round(seconds, 3), round(positions[-4] + 0.001, 3))
                positions.extend([sampled_at, *point, 0])
                previous = point
            if len(positions) < 8:
                continue
            departed = START + timedelta(seconds=DEPARTURE_GAP * len(trains))
            arrived = departed + timedelta(seconds=positions[-4])
            latest = max(latest, arrived)
            trains.append(
                {
                    "id": f"simulated-{route_id}-{shape_id}",
                    "name": f"{line} simulated train {len(trains) + 1:02}",
                    "availability": f"{_iso(departed)}/{_iso(arrived)}",
                    "position": {
                        "epoch": _iso(departed),
                        "cartographicDegrees": positions,
                        "interpolationAlgorithm": "LINEAR",
                        "interpolationDegree": 1,
                    },
                    "point": {
                        "pixelSize": 12,
                        "color": {"rgba": [255, 207, 89, 255]},
                        "outlineColor": {"rgba": [25, 37, 54, 255]},
                        "outlineWidth": 2,
                        "heightReference": "CLAMP_TO_GROUND",
                    },
                }
            )
    if not trains:
        raise ValueError("The feed has no non-empty Metrorex path to simulate.")
    return [
        {
            "id": "document",
            "version": "1.0",
            "name": "Bucharest Metro · synthetic playback",
            "clock": {
                "interval": f"{_iso(START)}/{_iso(latest)}",
                "currentTime": _iso(START),
                "multiplier": 30,
                "range": "CLAMPED",
                "step": "SYSTEM_CLOCK_MULTIPLIER",
            },
        },
        *trains,
    ]


def build_timeline(routes, route_shapes, stations):
    document = build_metro_project(routes, route_shapes, stations)
    document["name"] = "Bucharest Metro · simulated trains"
    authoring.set_renderer(document, "cesium")
    simulation = make_simulation(routes, route_shapes)
    layer = project.czml_layer("Simulated trains · illustrative times", data=simulation)
    layer["source"]["attribution"] = ATTRIBUTION
    layer_id = authoring.add_layer(document, layer)
    authoring.set_layer_metadata(
        document,
        layer_id,
        attribution=ATTRIBUTION,
        lineage=FEED_URL,
        abstract="Train times are synthetic. Route geometry comes from static GTFS.",
    )
    start, end = [
        datetime.fromisoformat(value) for value in simulation[0]["clock"]["interval"].split("/")
    ]
    # GeoLibre synchronizes the Cesium clock to the lower edge of a time filter.
    document["layers"][-1]["metadata"]["timeBinding"] = {
        "property": "simulationTime",
        "valueKind": "epochMs",
        "min": round(start.timestamp() * 1000),
        "max": round(end.timestamp() * 1000),
        "granularity": "hour",
        "window": {"unit": "hour", "before": 0, "after": 1},
    }
    frame_step = timedelta(seconds=15)
    dates = [_iso(start + frame_step * index) for index in range((end - start) // frame_step + 1)]
    if dates[-1] != _iso(end):
        dates.append(_iso(end))
    authoring.set_plugin_state(
        document,
        "maplibre-gl-time-slider",
        {
            "startDate": dates[0],
            "endDate": dates[-1],
            "currentDate": dates[0],
            "dates": dates,
            "granularity": "hour",
            "granularities": ["hour"],
            "sources": [],
            "speed": 400,
            "loop": False,
        },
        activate=True,
    )
    return document


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gtfs", type=Path, help=f"A local static GTFS ZIP from {FEED_URL}")
    parser.add_argument(
        "--output", type=Path, default=Path("bucharest-metro-timeline.geolibre.json")
    )
    args = parser.parse_args()
    try:
        result = authoring.save_project(args.output, build_timeline(*read_metro(args.gtfs)))
    except (BadZipFile, KeyError, OSError, ValueError) as error:
        parser.error(str(error))
    print(f"Saved {result}")


if __name__ == "__main__":
    main()
