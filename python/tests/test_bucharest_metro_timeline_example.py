from datetime import datetime
from pathlib import Path
from runpy import run_path


def test_synthetic_timeline_bounds_samples_and_uses_cesium(monkeypatch):
    examples = Path(__file__).parents[1] / "examples"
    monkeypatch.syspath_prepend(str(examples))
    script = run_path(str(examples / "bucharest_metro_timeline.py"))
    routes = {"4": {"route_short_name": "M4"}}
    shapes = {
        "4": [
            ("eastbound", [[26.10, 44.42], [26.10, 44.42], [26.12, 44.43]]),
            ("westbound", [[26.12, 44.43], [26.10, 44.42]]),
        ]
    }

    result = script["build_timeline"](routes, shapes, [("Example", [26.10, 44.42], ["M4"])])
    assert result["primaryRenderer"] == "cesium"
    assert "simulated" in result["name"]
    scene = result["layers"][-1]
    doc, first, second = scene["source"]["czmlData"]
    assert scene["source"]["attribution"] == script["ATTRIBUTION"]
    assert doc["id"] == "document"
    assert doc["clock"]["range"] == "CLAMPED"
    assert first["id"] != second["id"]
    for train in (first, second):
        samples = train["position"]["cartographicDegrees"]
        assert len(samples) == 8
        assert samples[0] == 0 < samples[4]
        assert train["point"]["heightReference"] == "CLAMP_TO_GROUND"
        started, ended = [datetime.fromisoformat(time) for time in train["availability"].split("/")]
        assert (ended - started).total_seconds() == samples[4]
    assert doc["clock"]["interval"].endswith(second["availability"].split("/")[1])
    start, end = doc["clock"]["interval"].split("/")
    assert scene["metadata"]["timeBinding"]["window"]["before"] == 0
    plugin = "maplibre-gl-time-slider"
    assert plugin in result["plugins"]["activePluginIds"]
    slider = result["plugins"]["settings"][plugin]
    assert slider["dates"][0] == start
    assert slider["dates"][-1] == end
