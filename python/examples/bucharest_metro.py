"""Build a tilted GeoLibre project from a local Bucharest-region static GTFS ZIP."""

from __future__ import annotations

import argparse
import csv
import io
import math
import re
from collections import defaultdict
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from geolibre import authoring, project

FEED_URL = "https://gtfs.tpbi.ro/regional/BUCHAREST-REGION.zip"
ATTRIBUTION = "ADTPBI · FlashWeb IT · Metrorex SA"
LINES = ("M1", "M2", "M3", "M4", "M5")
FALLBACK_COLORS = dict(
    zip(LINES, ("#d3a600", "#495676", "#da251c", "#3c746b", "#f7951e"), strict=True)
)


def _rows(archive, table):
    with archive.open(f"{table}.txt") as member:
        yield from csv.DictReader(io.TextIOWrapper(member, encoding="utf-8-sig"))


def _coordinate(row, longitude, latitude):
    lon, lat = float(row[longitude]), float(row[latitude])
    if not (math.isfinite(lon) and math.isfinite(lat) and -180 <= lon <= 180 and -90 <= lat <= 90):
        raise ValueError("The feed contains a coordinate outside WGS84 bounds.")
    return [lon, lat]


def read_metro(path):
    """Return Metrorex route metadata, shape vertices, and consolidated stops."""
    with ZipFile(path) as archive:
        agency_ids = {
            row["agency_id"]
            for row in _rows(archive, "agency")
            if row["agency_name"].casefold().startswith("metrorex")
        }
        routes = {
            row["route_id"]: row
            for row in _rows(archive, "routes")
            if row["agency_id"] in agency_ids
            and row["route_type"] == "1"
            and row["route_short_name"] in LINES
        }
        if not routes:
            raise ValueError("The archive has no Metrorex subway routes M1–M5.")
        trips = {
            row["trip_id"]: row for row in _rows(archive, "trips") if row["route_id"] in routes
        }
        shape_routes = defaultdict(set)
        for trip in trips.values():
            if trip["shape_id"]:
                shape_routes[trip["shape_id"]].add(trip["route_id"])
        shapes = defaultdict(list)
        for row in _rows(archive, "shapes"):
            if row["shape_id"] in shape_routes:
                shapes[row["shape_id"]].append(
                    (
                        int(row["shape_pt_sequence"]),
                        _coordinate(row, "shape_pt_lon", "shape_pt_lat"),
                    )
                )
        route_shapes = defaultdict(list)
        for shape_id, vertices in sorted(shapes.items()):
            coordinates = [point for _, point in sorted(vertices)]
            if len(coordinates) < 2:
                continue
            for route_id in sorted(shape_routes[shape_id]):
                route_shapes[route_id].append((shape_id, coordinates))

        stop_lines = defaultdict(set)
        for row in _rows(archive, "stop_times"):
            trip = trips.get(row["trip_id"])
            if trip:
                stop_lines[row["stop_id"]].add(routes[trip["route_id"]]["route_short_name"])
        stops = {row["stop_id"]: row for row in _rows(archive, "stops")}
        station_lines = defaultdict(set)
        for stop_id, lines in stop_lines.items():
            stop = stops.get(stop_id)
            if stop:
                station = stop.get("parent_station")
                station_lines[station if station in stops else stop_id].update(lines)
        stations = [
            (
                stops[station]["stop_name"],
                _coordinate(stops[station], "stop_lon", "stop_lat"),
                sorted(lines),
            )
            for station, lines in sorted(station_lines.items())
        ]
    if not route_shapes or not stations:
        raise ValueError("The Metrorex routes need both shape geometry and stop coordinates.")
    return routes, route_shapes, stations


def _feature(geometry, **properties):
    return {"type": "Feature", "geometry": geometry, "properties": properties}


def _source_layer(document, layer_name, features, notes, **style):
    data = {"type": "FeatureCollection", "features": features}
    layer = project.geojson_layer(layer_name, data, **style)
    layer["source"]["attribution"] = ATTRIBUTION
    layer_id = authoring.add_layer(document, layer)
    authoring.set_layer_metadata(
        document, layer_id, attribution=ATTRIBUTION, lineage=FEED_URL, abstract=notes
    )


def _station_footprint(center):
    lon, lat = center
    # A small schematic footprint, about 100 metres wide at Bucharest's latitude.
    dx, dy = 0.00063, 0.00045
    return [
        [lon - dx, lat - dy],
        [lon + dx, lat - dy],
        [lon + dx, lat + dy],
        [lon - dx, lat + dy],
        [lon - dx, lat - dy],
    ]


def build_metro_project(routes, route_shapes, stations):
    """Compose GeoLibre layers. Station columns encode interchange size, not depth."""
    document = project.build_empty_project(
        "Bucharest Metro · TPBI / FlashWeb IT / Metrorex", center=(26.1025, 44.4268), zoom=11.1
    )
    authoring.set_view(document, bearing=-18, pitch=55)
    for route_id, shapes in sorted(
        route_shapes.items(), key=lambda item: (routes[item[0]]["route_short_name"], item[0])
    ):
        route = routes[route_id]
        line = route["route_short_name"]
        color = route.get("route_color", "")
        color = f"#{color}" if re.fullmatch(r"[\da-fA-F]{6}", color) else FALLBACK_COLORS[line]
        features = [
            _feature({"type": "LineString", "coordinates": points}, line=line, shape=shape_id)
            for shape_id, points in shapes
        ]
        _source_layer(
            document,
            f"{line} · {route.get('route_long_name') or 'Metrorex'}",
            features,
            "Static GTFS route shapes. This view is for data exploration.",
            strokeColor=color,
            strokeWidth=4,
        )
    columns = [
        _feature(
            {"type": "Polygon", "coordinates": [_station_footprint(center)]},
            station=name,
            lines=" · ".join(lines),
            height=110 + 75 * (len(lines) - 1),
        )
        for name, center, lines in stations
    ]
    _source_layer(
        document,
        "Stations · height shows number of lines",
        columns,
        "Illustrative column heights represent the number of service lines at each station.",
        fillColor="#d5ebff",
        extrusionEnabled=True,
        extrusionColor="#d5ebff",
        extrusionHeightProperty="height",
    )
    return document


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gtfs", type=Path, help=f"A local static GTFS ZIP from {FEED_URL}")
    parser.add_argument("--output", type=Path, default=Path("bucharest-metro.geolibre.json"))
    args = parser.parse_args()
    try:
        result = authoring.save_project(args.output, build_metro_project(*read_metro(args.gtfs)))
    except (BadZipFile, KeyError, OSError, ValueError) as error:
        parser.error(str(error))
    print(f"Saved {result}")


if __name__ == "__main__":
    main()
