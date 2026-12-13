//! Pure-Rust Mapbox Vector Tile (MVT v2.1) projection, clipping, and PBF encoder.

#[cfg(any(feature = "native-duckdb", test))]
use super::wkb::decode_wkb_geometry;
use super::wkb::DecodedGeometry;
#[cfg(test)]
use super::NativeTileFeature;
use super::{NativeTileValue, MVT_BUFFER};
use std::collections::HashMap;
use std::f64::consts::PI;

// ---------------------------------------------------------------------------
// Pure-Rust MVT v2 PBF encoder (Mapbox Vector Tile Spec 2.1)
// ---------------------------------------------------------------------------

pub(super) fn write_varint(buf: &mut Vec<u8>, mut value: u64) {
    loop {
        if value < 0x80 {
            buf.push(value as u8);
            break;
        }
        buf.push(((value & 0x7F) as u8) | 0x80);
        value >>= 7;
    }
}

pub(super) fn write_tag(buf: &mut Vec<u8>, field_number: u32, wire_type: u32) {
    write_varint(buf, ((field_number << 3) | wire_type) as u64);
}

pub(super) fn write_bytes_field(buf: &mut Vec<u8>, field_number: u32, data: &[u8]) {
    write_tag(buf, field_number, 2);
    write_varint(buf, data.len() as u64);
    buf.extend_from_slice(data);
}

pub(super) fn write_packed_u32_field_with_scratch(
    buf: &mut Vec<u8>,
    scratch: &mut Vec<u8>,
    field_number: u32,
    values: &[u32],
) {
    if values.is_empty() {
        return;
    }
    scratch.clear();
    scratch.reserve(values.len() * 2);
    for &v in values {
        write_varint(scratch, v as u64);
    }
    write_bytes_field(buf, field_number, scratch);
}

pub(super) fn zigzag_i32(n: i32) -> u32 {
    ((n << 1) ^ (n >> 31)) as u32
}

pub(super) fn zigzag_i64(n: i64) -> u64 {
    ((n << 1) ^ (n >> 63)) as u64
}

pub(super) fn cmd_integer(id: u32, count: u32) -> u32 {
    (id & 0x7) | (count << 3)
}

/// Project a WGS84 `(lon, lat)` coordinate to integer MVT tile space `[0..extent]`.
pub(super) fn project_to_tile(
    lon: f64,
    lat: f64,
    z: u32,
    x: u32,
    y: u32,
    extent: i32,
) -> (i32, i32) {
    let n = (1u64 << z) as f64;
    let ext = extent as f64;
    let clamped_lat = lat.clamp(-85.051_128_78, 85.051_128_78);
    let lat_rad = clamped_lat.to_radians();
    let world_x = (lon + 180.0) / 360.0 * n;
    let world_y = (1.0 - (lat_rad.tan() + 1.0 / lat_rad.cos()).ln() / PI) * 0.5 * n;
    let tx = ((world_x - x as f64) * ext).round();
    let ty = ((world_y - y as f64) * ext).round();
    (
        tx.clamp(i32::MIN as f64 / 2.0, i32::MAX as f64 / 2.0) as i32,
        ty.clamp(i32::MIN as f64 / 2.0, i32::MAX as f64 / 2.0) as i32,
    )
}

pub(super) fn signed_ring_area(ring: &[(i32, i32)]) -> i128 {
    if ring.len() < 3 {
        return 0;
    }
    let mut area: i128 = 0;
    for i in 0..ring.len() {
        let (x1, y1) = ring[i];
        let (x2, y2) = ring[(i + 1) % ring.len()];
        area += (x1 as i128) * (y2 as i128) - (x2 as i128) * (y1 as i128);
    }
    area
}

/// Clip a single segment `(x0, y0) -> (x1, y1)` against the axis-aligned
/// rectangle `[min_x, max_x] x [min_y, max_y]` via Liang-Barsky.
pub(super) fn clip_segment_to_rect(
    p0: (f64, f64),
    p1: (f64, f64),
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
) -> Option<((f64, f64), (f64, f64))> {
    let dx = p1.0 - p0.0;
    let dy = p1.1 - p0.1;
    let mut t0 = 0.0f64;
    let mut t1 = 1.0f64;

    let checks = [
        (-dx, p0.0 - min_x),
        (dx, max_x - p0.0),
        (-dy, p0.1 - min_y),
        (dy, max_y - p0.1),
    ];
    for (p, q) in checks {
        if p == 0.0 {
            if q < 0.0 {
                return None;
            }
        } else {
            let r = q / p;
            if p < 0.0 {
                if r > t1 {
                    return None;
                }
                if r > t0 {
                    t0 = r;
                }
            } else {
                if r < t0 {
                    return None;
                }
                if r < t1 {
                    t1 = r;
                }
            }
        }
    }
    Some((
        (p0.0 + t0 * dx, p0.1 + t0 * dy),
        (p0.0 + t1 * dx, p0.1 + t1 * dy),
    ))
}

/// Clip a projected polyline to `[min_v, max_v] x [min_v, max_v]`, preserving
/// geometry already inside the box untouched and splitting lines that leave and
/// re-enter the buffered tile.
pub(super) fn clip_polyline_to_rect(
    coords: &[(i32, i32)],
    min_v: i32,
    max_v: i32,
) -> Vec<Vec<(i32, i32)>> {
    if coords.len() < 2 {
        return Vec::new();
    }
    if coords
        .iter()
        .all(|&(x, y)| x >= min_v && x <= max_v && y >= min_v && y <= max_v)
    {
        return vec![coords.to_vec()];
    }
    let min_f = min_v as f64;
    let max_f = max_v as f64;
    let mut out: Vec<Vec<(i32, i32)>> = Vec::new();
    let mut current: Vec<(i32, i32)> = Vec::new();

    for window in coords.windows(2) {
        let a = (window[0].0 as f64, window[0].1 as f64);
        let b = (window[1].0 as f64, window[1].1 as f64);
        if let Some((ca, cb)) = clip_segment_to_rect(a, b, min_f, min_f, max_f, max_f) {
            let ia = (
                ca.0.round().clamp(min_f, max_f) as i32,
                ca.1.round().clamp(min_f, max_f) as i32,
            );
            let ib = (
                cb.0.round().clamp(min_f, max_f) as i32,
                cb.1.round().clamp(min_f, max_f) as i32,
            );
            if current.last() != Some(&ia) {
                if !current.is_empty() {
                    if current.len() >= 2 {
                        out.push(std::mem::take(&mut current));
                    } else {
                        current.clear();
                    }
                }
                current.push(ia);
            }
            if current.last() != Some(&ib) {
                current.push(ib);
            }
            // If the segment exited before reaching `window[1]`, flush this part.
            if (cb.0 - b.0).abs() > 0.5 || (cb.1 - b.1).abs() > 0.5 {
                if current.len() >= 2 {
                    out.push(std::mem::take(&mut current));
                } else {
                    current.clear();
                }
            }
        } else if !current.is_empty() {
            if current.len() >= 2 {
                out.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
        }
    }
    if current.len() >= 2 {
        out.push(current);
    }
    out
}

/// Sutherland-Hodgman clip of a closed polygon ring against `[min_v, max_v]^2`.
pub(super) fn clip_ring_to_rect(ring: &[(i32, i32)], min_v: i32, max_v: i32) -> Vec<(i32, i32)> {
    if ring.len() < 3 {
        return Vec::new();
    }
    if ring
        .iter()
        .all(|&(x, y)| x >= min_v && x <= max_v && y >= min_v && y <= max_v)
    {
        return ring.to_vec();
    }
    let min_f = min_v as f64;
    let max_f = max_v as f64;
    let mut poly: Vec<(f64, f64)> = ring.iter().map(|&(x, y)| (x as f64, y as f64)).collect();
    if poly.len() >= 2 && poly.first() == poly.last() {
        poly.pop();
    }
    if poly.len() < 3 {
        return Vec::new();
    }

    let clip_edge = |input: &[(f64, f64)], edge: u8| -> Vec<(f64, f64)> {
        if input.is_empty() {
            return Vec::new();
        }
        let inside = |p: (f64, f64)| -> bool {
            match edge {
                0 => p.0 >= min_f,
                1 => p.0 <= max_f,
                2 => p.1 >= min_f,
                _ => p.1 <= max_f,
            }
        };
        let intersect = |a: (f64, f64), b: (f64, f64)| -> (f64, f64) {
            let dx = b.0 - a.0;
            let dy = b.1 - a.1;
            match edge {
                0 => {
                    let t = if dx.abs() > 1e-12 {
                        (min_f - a.0) / dx
                    } else {
                        0.0
                    };
                    (min_f, a.1 + t * dy)
                }
                1 => {
                    let t = if dx.abs() > 1e-12 {
                        (max_f - a.0) / dx
                    } else {
                        0.0
                    };
                    (max_f, a.1 + t * dy)
                }
                2 => {
                    let t = if dy.abs() > 1e-12 {
                        (min_f - a.1) / dy
                    } else {
                        0.0
                    };
                    (a.0 + t * dx, min_f)
                }
                _ => {
                    let t = if dy.abs() > 1e-12 {
                        (max_f - a.1) / dy
                    } else {
                        0.0
                    };
                    (a.0 + t * dx, max_f)
                }
            }
        };
        let mut output = Vec::with_capacity(input.len() + 4);
        let mut prev = *input.last().expect("non-empty");
        let mut prev_in = inside(prev);
        for &curr in input {
            let curr_in = inside(curr);
            if curr_in {
                if !prev_in {
                    output.push(intersect(prev, curr));
                }
                output.push(curr);
            } else if prev_in {
                output.push(intersect(prev, curr));
            }
            prev = curr;
            prev_in = curr_in;
        }
        output
    };

    for edge in 0..4u8 {
        poly = clip_edge(&poly, edge);
        if poly.len() < 3 {
            return Vec::new();
        }
    }

    let clipped: Vec<(i32, i32)> = poly
        .into_iter()
        .map(|(x, y)| {
            (
                x.round().clamp(min_f, max_f) as i32,
                y.round().clamp(min_f, max_f) as i32,
            )
        })
        .collect();
    // Collapse degenerate boundary spikes (e.g. A -> B -> A along a clip edge)
    // so clipped rings remain clean simple loops.
    let mut cleaned: Vec<(i32, i32)> = Vec::with_capacity(clipped.len());
    for pt in clipped {
        if cleaned.last() == Some(&pt) {
            continue;
        }
        if cleaned.len() >= 2 && cleaned[cleaned.len() - 2] == pt {
            cleaned.pop();
            continue;
        }
        cleaned.push(pt);
    }
    if cleaned.len() >= 2 && cleaned.first() == cleaned.last() {
        cleaned.pop();
    }
    cleaned
}

/// Split a clipped polygon ring that touches itself along the clip boundary
/// (e.g. a U-shaped polygon whose connector sits outside the tile) into
/// separate simple non-self-touching rings for MVT 2.1 compliance.
pub(super) fn split_self_touching_ring(ring: &[(i32, i32)]) -> Vec<Vec<(i32, i32)>> {
    if ring.len() < 3 {
        return Vec::new();
    }
    let mut stack: Vec<(i32, i32)> = Vec::with_capacity(ring.len());
    let mut seen: HashMap<(i32, i32), usize> = HashMap::with_capacity(ring.len());
    let mut rings: Vec<Vec<(i32, i32)>> = Vec::new();

    for &pt in ring {
        if let Some(&prev_idx) = seen.get(&pt) {
            let sub: Vec<(i32, i32)> = stack.drain(prev_idx..).collect();
            for v in &sub {
                seen.remove(v);
            }
            if sub.len() >= 3 && signed_ring_area(&sub) != 0 {
                rings.push(sub);
            }
            stack.push(pt);
            seen.insert(pt, stack.len() - 1);
        } else {
            seen.insert(pt, stack.len());
            stack.push(pt);
        }
    }
    if stack.len() >= 3 && signed_ring_area(&stack) != 0 {
        rings.push(stack);
    }
    rings
}

pub(super) fn encode_point_commands(points: &[(i32, i32)]) -> Vec<u32> {
    if points.is_empty() {
        return Vec::new();
    }
    let mut cmds = Vec::with_capacity(1 + points.len() * 2);
    cmds.push(cmd_integer(1, points.len() as u32)); // MoveTo
    let mut cx = 0i32;
    let mut cy = 0i32;
    for &(px, py) in points {
        cmds.push(zigzag_i32(px - cx));
        cmds.push(zigzag_i32(py - cy));
        cx = px;
        cy = py;
    }
    cmds
}

pub(super) fn encode_line_commands(lines: &[Vec<(i32, i32)>]) -> Vec<u32> {
    let mut cmds = Vec::new();
    let mut cx = 0i32;
    let mut cy = 0i32;
    for line in lines {
        // Deduplicate consecutive identical integer tile vertices.
        let mut dedup: Vec<(i32, i32)> = Vec::with_capacity(line.len());
        for &pt in line {
            if dedup.last() != Some(&pt) {
                dedup.push(pt);
            }
        }
        if dedup.len() < 2 {
            continue;
        }
        cmds.push(cmd_integer(1, 1)); // MoveTo
        cmds.push(zigzag_i32(dedup[0].0 - cx));
        cmds.push(zigzag_i32(dedup[0].1 - cy));
        cx = dedup[0].0;
        cy = dedup[0].1;

        let line_count = (dedup.len() - 1) as u32;
        cmds.push(cmd_integer(2, line_count)); // LineTo
        for &(px, py) in &dedup[1..] {
            cmds.push(zigzag_i32(px - cx));
            cmds.push(zigzag_i32(py - cy));
            cx = px;
            cy = py;
        }
    }
    cmds
}

pub(super) fn encode_polygon_commands(polygons: &[Vec<Vec<(i32, i32)>>]) -> Vec<u32> {
    let mut cmds = Vec::new();
    let mut cx = 0i32;
    let mut cy = 0i32;

    for rings in polygons {
        let mut exterior_emitted = false;
        for (ring_idx, raw_ring) in rings.iter().enumerate() {
            let is_exterior = ring_idx == 0;
            if !is_exterior && !exterior_emitted {
                break;
            }
            let mut ring: Vec<(i32, i32)> = Vec::with_capacity(raw_ring.len());
            for &pt in raw_ring {
                if ring.last() != Some(&pt) {
                    ring.push(pt);
                }
            }
            if ring.len() >= 2 && ring.first() == ring.last() {
                ring.pop();
            }
            if ring.len() < 3 {
                if is_exterior {
                    break;
                }
                continue;
            }
            let area = signed_ring_area(&ring);
            if area == 0 {
                if is_exterior {
                    break;
                }
                continue;
            }
            // MVT spec 2.1: in Y-down tile space, exterior rings have positive
            // signed area (clockwise visually) and interior holes have negative area.
            if (is_exterior && area < 0) || (!is_exterior && area > 0) {
                ring.reverse();
            }
            if is_exterior {
                exterior_emitted = true;
            }

            cmds.push(cmd_integer(1, 1)); // MoveTo
            cmds.push(zigzag_i32(ring[0].0 - cx));
            cmds.push(zigzag_i32(ring[0].1 - cy));
            cx = ring[0].0;
            cy = ring[0].1;

            let line_count = (ring.len() - 1) as u32;
            cmds.push(cmd_integer(2, line_count)); // LineTo
            for &(px, py) in &ring[1..] {
                cmds.push(zigzag_i32(px - cx));
                cmds.push(zigzag_i32(py - cy));
                cx = px;
                cy = py;
            }
            cmds.push(cmd_integer(7, 1)); // ClosePath
        }
    }
    cmds
}

pub(super) fn encode_mvt_value(val: &NativeTileValue) -> Vec<u8> {
    let mut buf = Vec::new();
    match val {
        NativeTileValue::String(s) => write_bytes_field(&mut buf, 1, s.as_bytes()),
        NativeTileValue::Double(d) => {
            write_tag(&mut buf, 3, 1); // 64-bit fixed
            buf.extend_from_slice(&d.to_le_bytes());
        }
        NativeTileValue::Int(i) => {
            if *i >= 0 {
                write_tag(&mut buf, 5, 0); // uint_value
                write_varint(&mut buf, *i as u64);
            } else {
                write_tag(&mut buf, 6, 0); // sint_value
                write_varint(&mut buf, zigzag_i64(*i));
            }
        }
        NativeTileValue::Bool(b) => {
            write_tag(&mut buf, 7, 0);
            write_varint(&mut buf, if *b { 1 } else { 0 });
        }
    }
    buf
}

pub(super) fn point_in_buffered_tile(px: i32, py: i32, extent: i32, buffer: i32) -> bool {
    px >= -buffer && px <= extent + buffer && py >= -buffer && py <= extent + buffer
}

pub(super) fn coords_intersect_tile(coords: &[(i32, i32)], extent: i32, buffer: i32) -> bool {
    if coords.is_empty() {
        return false;
    }
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;
    for &(px, py) in coords {
        min_x = min_x.min(px);
        min_y = min_y.min(py);
        max_x = max_x.max(px);
        max_y = max_y.max(py);
    }
    max_x >= -buffer && min_x <= extent + buffer && max_y >= -buffer && min_y <= extent + buffer
}

pub(super) fn point_in_ring_i32(px: i32, py: i32, ring: &[(i32, i32)]) -> bool {
    if ring.len() < 3 {
        return false;
    }
    let x = px as f64;
    let y = py as f64;
    let mut inside = false;
    let mut j = ring.len() - 1;
    for i in 0..ring.len() {
        let (xi, yi) = (ring[i].0 as f64, ring[i].1 as f64);
        let (xj, yj) = (ring[j].0 as f64, ring[j].1 as f64);
        if (yi > y) != (yj > y) {
            let x_int = (xj - xi) * (y - yi) / (yj - yi) + xi;
            if x < x_int {
                inside = !inside;
            }
        }
        j = i;
    }
    inside
}

pub(super) fn clip_polygon_to_tile_polygons(
    projected: &[Vec<(i32, i32)>],
    clip_min: i32,
    clip_max: i32,
) -> Vec<Vec<Vec<(i32, i32)>>> {
    let Some(outer) = projected.first() else {
        return Vec::new();
    };
    let clipped_outer = clip_ring_to_rect(outer, clip_min, clip_max);
    let simple_outers = split_self_touching_ring(&clipped_outer);
    if simple_outers.is_empty() {
        return Vec::new();
    }
    let clipped_holes: Vec<Vec<(i32, i32)>> = projected
        .iter()
        .skip(1)
        .flat_map(|hole| split_self_touching_ring(&clip_ring_to_rect(hole, clip_min, clip_max)))
        .collect();
    if simple_outers.len() == 1 {
        let mut rings = vec![simple_outers.into_iter().next().expect("len == 1")];
        rings.extend(clipped_holes);
        return vec![rings];
    }
    // When clipping splits a U-shaped polygon into multiple exterior rings,
    // assign each hole to the exterior ring that actually encloses it via
    // point-in-ring testing (falling back to bbox containment if on an edge).
    let mut polys: Vec<Vec<Vec<(i32, i32)>>> =
        simple_outers.into_iter().map(|ext| vec![ext]).collect();
    for hole in clipped_holes {
        if hole.is_empty() {
            continue;
        }
        let target_idx = polys
            .iter()
            .position(|poly| {
                hole.iter()
                    .any(|&(hx, hy)| point_in_ring_i32(hx, hy, &poly[0]))
            })
            .or_else(|| {
                let (hx, hy) = hole[0];
                polys.iter().position(|poly| {
                    let ext = &poly[0];
                    let min_x = ext.iter().map(|p| p.0).min().unwrap_or(i32::MAX);
                    let max_x = ext.iter().map(|p| p.0).max().unwrap_or(i32::MIN);
                    let min_y = ext.iter().map(|p| p.1).min().unwrap_or(i32::MAX);
                    let max_y = ext.iter().map(|p| p.1).max().unwrap_or(i32::MIN);
                    (min_x..=max_x).contains(&hx) && (min_y..=max_y).contains(&hy)
                })
            })
            .unwrap_or(0);
        polys[target_idx].push(hole);
    }
    polys
}

pub(super) fn flatten_geometry(geom: DecodedGeometry, out: &mut Vec<DecodedGeometry>) {
    match geom {
        DecodedGeometry::GeometryCollection(items) => {
            for item in items {
                flatten_geometry(item, out);
            }
        }
        other => out.push(other),
    }
}

/// Project, clip, and encode a single atomic geometry into MVT v2 geometry
/// commands in one pass. Returns `None` when the geometry falls outside the
/// buffered tile or simplifies to empty commands.
pub(super) fn project_and_encode_atomic_geometry(
    geom: DecodedGeometry,
    z: u32,
    x: u32,
    y: u32,
    extent: i32,
    clip_min: i32,
    clip_max: i32,
) -> Option<(u32, Vec<u32>)> {
    let (mvt_geom_type, geom_cmds) = match geom {
        DecodedGeometry::Point(lon, lat) => {
            let pt = project_to_tile(lon, lat, z, x, y, extent);
            if !point_in_buffered_tile(pt.0, pt.1, extent, MVT_BUFFER) {
                return None;
            }
            (1u32, encode_point_commands(&[pt]))
        }
        DecodedGeometry::MultiPoint(pts) => {
            let projected: Vec<(i32, i32)> = pts
                .into_iter()
                .map(|(lon, lat)| project_to_tile(lon, lat, z, x, y, extent))
                .filter(|&(px, py)| point_in_buffered_tile(px, py, extent, MVT_BUFFER))
                .collect();
            if projected.is_empty() {
                return None;
            }
            (1u32, encode_point_commands(&projected))
        }
        DecodedGeometry::LineString(coords) => {
            let projected: Vec<(i32, i32)> = coords
                .into_iter()
                .map(|(lon, lat)| project_to_tile(lon, lat, z, x, y, extent))
                .collect();
            if !coords_intersect_tile(&projected, extent, MVT_BUFFER) {
                return None;
            }
            let clipped = clip_polyline_to_rect(&projected, clip_min, clip_max);
            if clipped.is_empty() {
                return None;
            }
            (2u32, encode_line_commands(&clipped))
        }
        DecodedGeometry::MultiLineString(lines) => {
            let mut clipped_lines: Vec<Vec<(i32, i32)>> = Vec::new();
            for line in lines {
                let projected: Vec<(i32, i32)> = line
                    .into_iter()
                    .map(|(lon, lat)| project_to_tile(lon, lat, z, x, y, extent))
                    .collect();
                if coords_intersect_tile(&projected, extent, MVT_BUFFER) {
                    clipped_lines.extend(clip_polyline_to_rect(&projected, clip_min, clip_max));
                }
            }
            if clipped_lines.is_empty() {
                return None;
            }
            (2u32, encode_line_commands(&clipped_lines))
        }
        DecodedGeometry::Polygon(rings) => {
            let projected: Vec<Vec<(i32, i32)>> = rings
                .into_iter()
                .map(|ring| {
                    ring.into_iter()
                        .map(|(lon, lat)| project_to_tile(lon, lat, z, x, y, extent))
                        .collect::<Vec<_>>()
                })
                .collect();
            if projected
                .first()
                .map(|outer| !coords_intersect_tile(outer, extent, MVT_BUFFER))
                .unwrap_or(true)
            {
                return None;
            }
            let clipped_polys = clip_polygon_to_tile_polygons(&projected, clip_min, clip_max);
            if clipped_polys.is_empty() {
                return None;
            }
            (3u32, encode_polygon_commands(&clipped_polys))
        }
        DecodedGeometry::MultiPolygon(polys) => {
            let mut clipped_polys: Vec<Vec<Vec<(i32, i32)>>> = Vec::new();
            for rings in polys {
                let projected: Vec<Vec<(i32, i32)>> = rings
                    .into_iter()
                    .map(|ring| {
                        ring.into_iter()
                            .map(|(lon, lat)| project_to_tile(lon, lat, z, x, y, extent))
                            .collect::<Vec<_>>()
                    })
                    .collect();
                if projected
                    .first()
                    .map(|outer| !coords_intersect_tile(outer, extent, MVT_BUFFER))
                    .unwrap_or(true)
                {
                    continue;
                }
                clipped_polys.extend(clip_polygon_to_tile_polygons(
                    &projected, clip_min, clip_max,
                ));
            }
            if clipped_polys.is_empty() {
                return None;
            }
            (3u32, encode_polygon_commands(&clipped_polys))
        }
        DecodedGeometry::GeometryCollection(_) => return None,
    };

    if geom_cmds.is_empty() {
        None
    } else {
        Some((mvt_geom_type, geom_cmds))
    }
}

#[cfg(test)]
pub(super) fn decoded_geometry_is_renderable(
    decoded: DecodedGeometry,
    z: u32,
    x: u32,
    y: u32,
    extent: i32,
) -> bool {
    let clip_min = -MVT_BUFFER;
    let clip_max = extent + MVT_BUFFER;
    let mut atomic = Vec::new();
    flatten_geometry(decoded, &mut atomic);
    atomic.into_iter().any(|geom| {
        project_and_encode_atomic_geometry(geom, z, x, y, extent, clip_min, clip_max).is_some()
    })
}

/// Streaming tag writer bound to an [`MvtLayerEncoder`] so database rows can
/// push `(pre_interned_key_idx, value)` pairs directly without allocating an
/// intermediate `Vec<(String, NativeTileValue)>` or cloning column names.
pub(crate) struct MvtTagWriter<'a> {
    encoder: &'a mut MvtLayerEncoder,
    tags: &'a mut Vec<u32>,
}

impl MvtTagWriter<'_> {
    pub(crate) fn push_str(&mut self, key_idx: u32, value: &str) {
        let val_idx = self.encoder.intern_str(value);
        self.tags.push(key_idx);
        self.tags.push(val_idx);
    }

    pub(crate) fn push_int(&mut self, key_idx: u32, value: i64) {
        let val_idx = self.encoder.intern_int(value);
        self.tags.push(key_idx);
        self.tags.push(val_idx);
    }

    pub(crate) fn push_double(&mut self, key_idx: u32, value: f64) {
        let val_idx = self.encoder.intern_double(value);
        self.tags.push(key_idx);
        self.tags.push(val_idx);
    }

    #[cfg(any(feature = "native-duckdb", test))]
    pub(crate) fn push_bool(&mut self, key_idx: u32, value: bool) {
        let val_idx = self.encoder.intern_bool(value);
        self.tags.push(key_idx);
        self.tags.push(val_idx);
    }
}

/// Single-pass streaming MVT v2 layer encoder.
///
/// Decodes, projects, clips, and encodes each feature's geometry commands once
/// while interning attribute keys (optionally pre-interned once per tile) and
/// values into shared layer tables, streaming encoded feature protobuf bytes
/// directly into a single contiguous buffer before writing the Tile/Layer frame
/// in [`Self::finish`].
pub(crate) struct MvtLayerEncoder {
    z: u32,
    x: u32,
    y: u32,
    extent: i32,
    clip_min: i32,
    clip_max: i32,
    keys: Vec<String>,
    key_map: HashMap<String, u32>,
    values: Vec<NativeTileValue>,
    string_values: HashMap<String, u32>,
    int_values: HashMap<i64, u32>,
    double_values: HashMap<u64, u32>,
    #[cfg_attr(not(any(feature = "native-duckdb", test)), allow(dead_code))]
    bool_values: [Option<u32>; 2],
    features_buf: Vec<u8>,
    scratch_tags: Vec<u32>,
    scratch_feature_buf: Vec<u8>,
    scratch_packed_buf: Vec<u8>,
    accepted_source_features: usize,
}

impl MvtLayerEncoder {
    pub(crate) fn new(z: u32, x: u32, y: u32, extent: i32) -> Self {
        Self {
            z,
            x,
            y,
            extent,
            clip_min: -MVT_BUFFER,
            clip_max: extent + MVT_BUFFER,
            keys: Vec::new(),
            key_map: HashMap::new(),
            values: Vec::new(),
            string_values: HashMap::new(),
            int_values: HashMap::new(),
            double_values: HashMap::new(),
            bool_values: [None, None],
            features_buf: Vec::new(),
            scratch_tags: Vec::new(),
            scratch_feature_buf: Vec::new(),
            scratch_packed_buf: Vec::new(),
            accepted_source_features: 0,
        }
    }

    pub(crate) fn accepted_source_features(&self) -> usize {
        self.accepted_source_features
    }

    /// Pre-intern a query's property column names once per tile so per-row tag
    /// emission indexes directly by `u32` without hashing or cloning column names.
    pub(crate) fn pre_intern_keys(&mut self, columns: &[String]) -> Vec<u32> {
        let mut ids = Vec::with_capacity(columns.len());
        for col in columns {
            ids.push(self.intern_key(col));
        }
        ids
    }

    pub(super) fn intern_key(&mut self, key: &str) -> u32 {
        if let Some(&idx) = self.key_map.get(key) {
            return idx;
        }
        let idx = self.keys.len() as u32;
        let owned = key.to_string();
        self.keys.push(owned.clone());
        self.key_map.insert(owned, idx);
        idx
    }

    pub(crate) fn intern_str(&mut self, s: &str) -> u32 {
        if let Some(&idx) = self.string_values.get(s) {
            return idx;
        }
        let idx = self.values.len() as u32;
        let owned = s.to_owned();
        self.values.push(NativeTileValue::String(owned.clone()));
        self.string_values.insert(owned, idx);
        idx
    }

    pub(crate) fn intern_int(&mut self, i: i64) -> u32 {
        if let Some(&idx) = self.int_values.get(&i) {
            return idx;
        }
        let idx = self.values.len() as u32;
        self.values.push(NativeTileValue::Int(i));
        self.int_values.insert(i, idx);
        idx
    }

    pub(crate) fn intern_double(&mut self, d: f64) -> u32 {
        let bits = d.to_bits();
        if let Some(&idx) = self.double_values.get(&bits) {
            return idx;
        }
        let idx = self.values.len() as u32;
        self.values.push(NativeTileValue::Double(d));
        self.double_values.insert(bits, idx);
        idx
    }

    #[cfg(any(feature = "native-duckdb", test))]
    pub(crate) fn intern_bool(&mut self, b: bool) -> u32 {
        let slot = usize::from(b);
        if let Some(idx) = self.bool_values[slot] {
            return idx;
        }
        let idx = self.values.len() as u32;
        self.values.push(NativeTileValue::Bool(b));
        self.bool_values[slot] = Some(idx);
        idx
    }

    #[cfg(test)]
    pub(super) fn intern_value(&mut self, value: &NativeTileValue) -> u32 {
        match value {
            NativeTileValue::String(s) => self.intern_str(s),
            NativeTileValue::Int(i) => self.intern_int(*i),
            NativeTileValue::Double(d) => self.intern_double(*d),
            NativeTileValue::Bool(b) => self.intern_bool(*b),
        }
    }

    /// Project, clip, and stream a decoded geometry directly into the tile
    /// buffer, invoking `write_tags` ONLY when at least one atomic geometry
    /// survives clipping inside the tile.
    pub(crate) fn push_decoded_with_tag_writer<F>(
        &mut self,
        id: Option<u64>,
        decoded: DecodedGeometry,
        write_tags: F,
    ) -> bool
    where
        F: FnOnce(&mut MvtTagWriter<'_>),
    {
        let mut atomic_geoms = Vec::new();
        flatten_geometry(decoded, &mut atomic_geoms);
        let keep_feature_id = atomic_geoms.len() == 1;

        let mut encoded_geoms: Vec<(u32, Vec<u32>)> = Vec::with_capacity(atomic_geoms.len());
        for geom in atomic_geoms {
            if let Some(encoded) = project_and_encode_atomic_geometry(
                geom,
                self.z,
                self.x,
                self.y,
                self.extent,
                self.clip_min,
                self.clip_max,
            ) {
                encoded_geoms.push(encoded);
            }
        }
        if encoded_geoms.is_empty() {
            return false;
        }

        let mut tags = std::mem::take(&mut self.scratch_tags);
        tags.clear();
        {
            let mut writer = MvtTagWriter {
                encoder: self,
                tags: &mut tags,
            };
            write_tags(&mut writer);
        }

        let mut f_buf = std::mem::take(&mut self.scratch_feature_buf);
        let mut packed_buf = std::mem::take(&mut self.scratch_packed_buf);
        for (mvt_geom_type, geom_cmds) in encoded_geoms {
            f_buf.clear();
            if keep_feature_id {
                if let Some(feature_id) = id {
                    write_tag(&mut f_buf, 1, 0);
                    write_varint(&mut f_buf, feature_id);
                }
            }
            write_packed_u32_field_with_scratch(&mut f_buf, &mut packed_buf, 2, &tags);
            write_tag(&mut f_buf, 3, 0);
            write_varint(&mut f_buf, mvt_geom_type as u64);
            write_packed_u32_field_with_scratch(&mut f_buf, &mut packed_buf, 4, &geom_cmds);
            write_bytes_field(&mut self.features_buf, 2, &f_buf);
        }
        self.scratch_tags = tags;
        self.scratch_feature_buf = f_buf;
        self.scratch_packed_buf = packed_buf;
        self.accepted_source_features += 1;
        true
    }

    /// Decode a borrowed WKB/GeoPackage-WKB slice and stream it directly into
    /// the tile without copying the WKB bytes.
    #[cfg(any(feature = "native-duckdb", test))]
    pub(crate) fn push_wkb_with_tag_writer<F>(
        &mut self,
        id: Option<u64>,
        wkb: &[u8],
        write_tags: F,
    ) -> bool
    where
        F: FnOnce(&mut MvtTagWriter<'_>),
    {
        let decoded = match decode_wkb_geometry(wkb) {
            Ok(Some(geom)) => geom,
            Ok(None) | Err(_) => return false,
        };
        self.push_decoded_with_tag_writer(id, decoded, write_tags)
    }

    #[cfg(test)]
    pub(super) fn push_decoded_with_props<'a, F>(
        &mut self,
        id: Option<u64>,
        decoded: DecodedGeometry,
        read_properties: F,
    ) -> bool
    where
        F: FnOnce() -> std::borrow::Cow<'a, [(String, NativeTileValue)]>,
    {
        self.push_decoded_with_tag_writer(id, decoded, |writer| {
            let props = read_properties();
            for (k, v) in props.as_ref() {
                let key_idx = writer.encoder.intern_key(k);
                let val_idx = writer.encoder.intern_value(v);
                writer.tags.push(key_idx);
                writer.tags.push(val_idx);
            }
        })
    }

    #[cfg(test)]
    pub(super) fn push_feature_ref(&mut self, feat: &NativeTileFeature) -> bool {
        let decoded = match decode_wkb_geometry(&feat.wkb) {
            Ok(Some(geom)) => geom,
            Ok(None) | Err(_) => return false,
        };
        self.push_decoded_with_props(feat.id, decoded, || {
            std::borrow::Cow::Borrowed(feat.properties.as_slice())
        })
    }

    pub(crate) fn finish(self, layer_name: &str) -> Option<Vec<u8>> {
        if self.features_buf.is_empty() {
            return None;
        }

        let mut layer_buf = Vec::with_capacity(self.features_buf.len() + 256);
        // version = 2 (field 15, varint)
        write_tag(&mut layer_buf, 15, 0);
        write_varint(&mut layer_buf, 2);
        // name (field 1, string)
        write_bytes_field(&mut layer_buf, 1, layer_name.as_bytes());
        // features (field 2, repeated message) — already framed as field 2 bytes
        layer_buf.extend_from_slice(&self.features_buf);
        // keys (field 3, repeated string)
        for k in &self.keys {
            write_bytes_field(&mut layer_buf, 3, k.as_bytes());
        }
        // values (field 4, repeated Value message)
        for v in &self.values {
            let v_buf = encode_mvt_value(v);
            write_bytes_field(&mut layer_buf, 4, &v_buf);
        }
        // extent (field 5, uint32)
        write_tag(&mut layer_buf, 5, 0);
        write_varint(&mut layer_buf, self.extent as u64);

        // Tile { repeated Layer layers = 3; }
        let mut tile_buf = Vec::with_capacity(layer_buf.len() + 8);
        write_bytes_field(&mut tile_buf, 3, &layer_buf);
        Some(tile_buf)
    }
}

/// Encode decoded native features into a binary MVT v2 PBF tile.
/// Returns `Ok(None)` when no features intersect or project into the tile.
#[cfg(test)]
pub(crate) fn encode_mvt_v2_tile(
    layer_name: &str,
    z: u32,
    x: u32,
    y: u32,
    extent: i32,
    features: &[NativeTileFeature],
) -> Result<Option<Vec<u8>>, String> {
    if features.is_empty() {
        return Ok(None);
    }

    let mut encoder = MvtLayerEncoder::new(z, x, y, extent);
    for feat in features {
        encoder.push_feature_ref(feat);
    }
    Ok(encoder.finish(layer_name))
}
