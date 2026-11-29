# Bucharest Metro in 3D

Build a GeoLibre project showing Metrorex routes M1–M5 from a local static GTFS archive. The saved MapLibre camera is tilted. Station columns use different heights to show the number of route labels serving each station. These are illustrative columns.

1. Install the GeoLibre Python package.
2. Download the [Bucharest-region static GTFS ZIP](https://gtfs.tpbi.ro/regional/BUCHAREST-REGION.zip) from TPBI. Leave the archive zipped.
3. From the repository root, run:

   ```bash
   python python/examples/bucharest_metro.py /path/to/BUCHAREST-REGION.zip
   ```

4. Open `bucharest-metro.geolibre.json` in GeoLibre. Use the named layers to isolate a line or turn station columns off.

The example uses the feed's route shapes and groups platform stops by their parent station. It retains separate route variants, including the branches of M5. Availability and geometry depend on the ZIP version.

Data attribution: ADTPBI, FlashWeb IT, and Metrorex SA. This example distributes its authoring code. Follow [TPBI's open-data guidance](https://tpbi.ro/en/tpbi-the-only-institution-offering-open-format-information-how-can-you-use-open-data/) and verify the feed's reuse terms before sharing a generated project, which embeds data from the archive.

## Simulated train timeline

```bash
python python/examples/bucharest_metro_timeline.py /path/to/BUCHAREST-REGION.zip
```

Open `bucharest-metro-timeline.geolibre.json` in GeoLibre. The project opens in Cesium and contains an inline CZML layer. Use the Time Slider to scrub or play the simulation. Each route shape has a fictional departure, and trains follow it at an illustrative constant speed. The markers are for a data-visualization demo, with no operating timetable, vehicle identifiers, or live positions.
