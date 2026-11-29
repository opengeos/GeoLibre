from pathlib import Path
from runpy import run_path
from zipfile import ZipFile


def test_bucharest_example_filters_and_styles_metro(tmp_path):
    script = run_path(str(Path(__file__).parents[1] / "examples" / "bucharest_metro.py"))
    path = tmp_path / "sample.zip"
    tables = {
        "agency": "agency_id,agency_name\n2,Metrorex SA\n1,Other",
        "routes": (
            "route_id,agency_id,route_type,route_short_name,route_color\n"
            "one,2,1,M1,123abc\ntwo,2,1,M2,\nbus,1,3,M1,ffffff"
        ),
        "trips": "route_id,trip_id,shape_id\none,A,G1\ntwo,B,G2\nbus,C,G3",
        "shapes": (
            "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
            "G1,44.43,26.12,1\nG1,44.42,26.10,0\nG2,44.41,26.10,0\nG2,44.42,26.10,1\n"
            "G3,44.41,26.12,1\nG3,44.40,26.11,0"
        ),
        "stop_times": "trip_id,stop_id\nA,P1\nB,P2\nC,P3",
        "stops": (
            "stop_id,stop_name,stop_lat,stop_lon,parent_station\n"
            "S,Union,44.42,26.10,\nP1,Union platform 1,44.42,26.10,S\n"
            "P2,Union platform 2,44.42,26.10,S\n"
            "P3,Bus stop,44.41,26.12,"
        ),
    }
    with ZipFile(path, "w") as archive:
        for name, content in tables.items():
            archive.writestr(f"{name}.txt", content)

    routes, shapes, stations = script["read_metro"](path)
    assert list(routes) == ["one", "two"]
    assert shapes["one"][0][1] == [[26.10, 44.42], [26.12, 44.43]]
    assert stations == [("Union", [26.10, 44.42], ["M1", "M2"])]
    result = script["build_metro_project"](routes, shapes, stations)
    assert result["mapView"]["pitch"] == 55
    assert len(result["layers"]) == 3
    assert all(
        layer["source"]["attribution"] == script["ATTRIBUTION"] for layer in result["layers"]
    )
    column = result["layers"][-1]["geojson"]["features"][0]
    assert column["properties"]["height"] == 185
    ring = column["geometry"]["coordinates"][0]
    assert ring[0] == ring[-1]
