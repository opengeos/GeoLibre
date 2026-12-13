//! WKB and GeoPackage Binary WKB geometry decoding and bounding-box extraction.

// ---------------------------------------------------------------------------
// WKB + GeoPackage Binary WKB decoder
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum DecodedGeometry {
    Point(f64, f64),
    MultiPoint(Vec<(f64, f64)>),
    LineString(Vec<(f64, f64)>),
    MultiLineString(Vec<Vec<(f64, f64)>>),
    Polygon(Vec<Vec<(f64, f64)>>),
    MultiPolygon(Vec<Vec<Vec<(f64, f64)>>>),
    GeometryCollection(Vec<DecodedGeometry>),
}

pub(super) struct ByteReader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> ByteReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.pos)
    }

    fn read_u8(&mut self) -> Result<u8, String> {
        if self.pos >= self.bytes.len() {
            return Err("Unexpected EOF reading WKB byte".to_string());
        }
        let b = self.bytes[self.pos];
        self.pos += 1;
        Ok(b)
    }

    fn read_u32(&mut self, le: bool) -> Result<u32, String> {
        if self.remaining() < 4 {
            return Err("Unexpected EOF reading WKB u32".to_string());
        }
        let arr: [u8; 4] = self.bytes[self.pos..self.pos + 4]
            .try_into()
            .map_err(|_| "Invalid WKB u32 slice".to_string())?;
        self.pos += 4;
        Ok(if le {
            u32::from_le_bytes(arr)
        } else {
            u32::from_be_bytes(arr)
        })
    }

    fn read_f64(&mut self, le: bool) -> Result<f64, String> {
        if self.remaining() < 8 {
            return Err("Unexpected EOF reading WKB f64".to_string());
        }
        let arr: [u8; 8] = self.bytes[self.pos..self.pos + 8]
            .try_into()
            .map_err(|_| "Invalid WKB f64 slice".to_string())?;
        self.pos += 8;
        Ok(if le {
            f64::from_le_bytes(arr)
        } else {
            f64::from_be_bytes(arr)
        })
    }

    fn skip(&mut self, count: usize) -> Result<(), String> {
        if self.remaining() < count {
            return Err("Unexpected EOF skipping WKB bytes".to_string());
        }
        self.pos += count;
        Ok(())
    }
}

/// Strip an optional GeoPackage Binary (`GP`) header from a WKB geometry blob.
pub(crate) fn strip_gpkg_wkb_header(bytes: &[u8]) -> Result<&[u8], String> {
    if bytes.len() >= 8 && bytes[0] == b'G' && bytes[1] == b'P' {
        let flags = bytes[3];
        // Bit 4 (0x10) indicates an empty geometry.
        if (flags & 0x10) != 0 {
            return Ok(&[]);
        }
        let envelope_indicator = (flags >> 1) & 0x07;
        let envelope_bytes = match envelope_indicator {
            0 => 0usize,
            1 => 32usize,
            2 | 3 => 48usize,
            4 => 64usize,
            _ => return Err("Unsupported GeoPackage binary envelope indicator".to_string()),
        };
        let header_len = 8 + envelope_bytes;
        if bytes.len() < header_len {
            return Err("Truncated GeoPackage binary geometry header".to_string());
        }
        Ok(&bytes[header_len..])
    } else {
        Ok(bytes)
    }
}

/// Extract the 2D bounding box `[minx, miny, maxx, maxy]` from a GeoPackage
/// Binary (`GP`) header envelope if present, without decoding the full WKB body.
pub(super) fn gpkg_header_envelope(bytes: &[u8]) -> Option<[f64; 4]> {
    if bytes.len() < 8 || bytes[0] != b'G' || bytes[1] != b'P' {
        return None;
    }
    let flags = bytes[3];
    if (flags & 0x10) != 0 {
        return None;
    }
    let le = (flags & 0x01) != 0;
    let envelope_indicator = (flags >> 1) & 0x07;
    if envelope_indicator == 0 || envelope_indicator > 4 || bytes.len() < 40 {
        return None;
    }
    let read_f64 = |offset: usize| -> f64 {
        let mut arr = [0u8; 8];
        arr.copy_from_slice(&bytes[offset..offset + 8]);
        if le {
            f64::from_le_bytes(arr)
        } else {
            f64::from_be_bytes(arr)
        }
    };
    let minx = read_f64(8);
    let maxx = read_f64(16);
    let miny = read_f64(24);
    let maxy = read_f64(32);
    if minx.is_finite() && miny.is_finite() && maxx.is_finite() && maxy.is_finite() {
        Some([minx, miny, maxx, maxy])
    } else {
        None
    }
}

pub(super) fn geometry_bbox(geom: &DecodedGeometry) -> Option<[f64; 4]> {
    let mut minx = f64::INFINITY;
    let mut miny = f64::INFINITY;
    let mut maxx = f64::NEG_INFINITY;
    let mut maxy = f64::NEG_INFINITY;
    fn visit(
        geom: &DecodedGeometry,
        minx: &mut f64,
        miny: &mut f64,
        maxx: &mut f64,
        maxy: &mut f64,
    ) {
        let mut push = |x: f64, y: f64| {
            if x.is_finite() && y.is_finite() {
                *minx = minx.min(x);
                *miny = miny.min(y);
                *maxx = maxx.max(x);
                *maxy = maxy.max(y);
            }
        };
        match geom {
            DecodedGeometry::Point(x, y) => push(*x, *y),
            DecodedGeometry::MultiPoint(pts) | DecodedGeometry::LineString(pts) => {
                for &(x, y) in pts {
                    push(x, y);
                }
            }
            DecodedGeometry::MultiLineString(lines) | DecodedGeometry::Polygon(lines) => {
                for line in lines {
                    for &(x, y) in line {
                        push(x, y);
                    }
                }
            }
            DecodedGeometry::MultiPolygon(polys) => {
                for poly in polys {
                    for ring in poly {
                        for &(x, y) in ring {
                            push(x, y);
                        }
                    }
                }
            }
            DecodedGeometry::GeometryCollection(items) => {
                for item in items {
                    visit(item, minx, miny, maxx, maxy);
                }
            }
        }
    }
    visit(geom, &mut minx, &mut miny, &mut maxx, &mut maxy);
    if minx.is_finite() && miny.is_finite() && maxx.is_finite() && maxy.is_finite() {
        Some([minx, miny, maxx, maxy])
    } else {
        None
    }
}

pub(super) fn bboxes_intersect(a: [f64; 4], b: [f64; 4]) -> bool {
    a[2] >= b[0] && a[0] <= b[2] && a[3] >= b[1] && a[1] <= b[3]
}

pub(super) const MAX_WKB_NESTING_DEPTH: usize = 8;

/// Decode standard ISO WKB, EWKB, or GeoPackage Binary WKB into a 2D geometry.
pub(crate) fn decode_wkb_geometry(raw: &[u8]) -> Result<Option<DecodedGeometry>, String> {
    let wkb = strip_gpkg_wkb_header(raw)?;
    if wkb.is_empty() {
        return Ok(None);
    }
    let mut reader = ByteReader::new(wkb);
    decode_wkb_inner(&mut reader, 0)
}

pub(super) fn read_point_xy(
    reader: &mut ByteReader<'_>,
    le: bool,
    has_z: bool,
    has_m: bool,
) -> Result<(f64, f64), String> {
    let x = reader.read_f64(le)?;
    let y = reader.read_f64(le)?;
    if has_z {
        reader.skip(8)?;
    }
    if has_m {
        reader.skip(8)?;
    }
    Ok((x, y))
}

pub(super) fn read_coord_seq(
    reader: &mut ByteReader<'_>,
    le: bool,
    has_z: bool,
    has_m: bool,
) -> Result<Vec<(f64, f64)>, String> {
    let count = reader.read_u32(le)? as usize;
    let point_bytes = 16 + if has_z { 8 } else { 0 } + if has_m { 8 } else { 0 };
    if count.saturating_mul(point_bytes) > reader.remaining() {
        return Err("WKB coordinate sequence exceeds buffer length".to_string());
    }
    let mut coords = Vec::with_capacity(count);
    for _ in 0..count {
        coords.push(read_point_xy(reader, le, has_z, has_m)?);
    }
    Ok(coords)
}

pub(super) fn decode_wkb_inner(
    reader: &mut ByteReader<'_>,
    depth: usize,
) -> Result<Option<DecodedGeometry>, String> {
    if depth > MAX_WKB_NESTING_DEPTH {
        return Err("WKB geometry nesting exceeds maximum depth".to_string());
    }
    let byte_order = reader.read_u8()?;
    let le = match byte_order {
        0 => false,
        1 => true,
        _ => return Err(format!("Invalid WKB byte order: {byte_order}")),
    };
    let raw_type = reader.read_u32(le)?;
    let ewkb_z = (raw_type & 0x8000_0000) != 0;
    let ewkb_m = (raw_type & 0x4000_0000) != 0;
    let ewkb_srid = (raw_type & 0x2000_0000) != 0;
    if ewkb_srid {
        reader.skip(4)?;
    }
    let iso_type = raw_type & 0x1FFF_FFFF;
    let geom_type = iso_type % 1000;
    let iso_dim = iso_type / 1000;
    let has_z = ewkb_z || iso_dim == 1 || iso_dim == 3;
    let has_m = ewkb_m || iso_dim == 2 || iso_dim == 3;

    match geom_type {
        1 => {
            let (x, y) = read_point_xy(reader, le, has_z, has_m)?;
            if !x.is_finite() || !y.is_finite() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::Point(x, y)))
        }
        2 => {
            let coords = read_coord_seq(reader, le, has_z, has_m)?;
            if coords.len() < 2 {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::LineString(coords)))
        }
        3 => {
            let num_rings = reader.read_u32(le)? as usize;
            if num_rings > reader.remaining() / 4 {
                return Err("WKB polygon ring count exceeds buffer".to_string());
            }
            let mut rings = Vec::with_capacity(num_rings);
            let mut exterior_valid = false;
            for ring_idx in 0..num_rings {
                let ring = read_coord_seq(reader, le, has_z, has_m)?;
                if ring_idx == 0 {
                    if ring.len() < 3 {
                        // Consume remaining rings so nested readers stay aligned,
                        // but never promote an interior hole to exterior.
                        exterior_valid = false;
                    } else {
                        exterior_valid = true;
                        rings.push(ring);
                    }
                } else if exterior_valid && ring.len() >= 3 {
                    rings.push(ring);
                }
            }
            if !exterior_valid || rings.is_empty() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::Polygon(rings)))
        }
        4 => {
            let num_pts = reader.read_u32(le)? as usize;
            if num_pts > reader.remaining() / 5 {
                return Err("WKB MultiPoint count exceeds buffer".to_string());
            }
            let mut pts = Vec::with_capacity(num_pts);
            for _ in 0..num_pts {
                if let Some(DecodedGeometry::Point(x, y)) = decode_wkb_inner(reader, depth + 1)? {
                    pts.push((x, y));
                }
            }
            if pts.is_empty() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::MultiPoint(pts)))
        }
        5 => {
            let num_lines = reader.read_u32(le)? as usize;
            if num_lines > reader.remaining() / 5 {
                return Err("WKB MultiLineString count exceeds buffer".to_string());
            }
            let mut lines = Vec::with_capacity(num_lines);
            for _ in 0..num_lines {
                if let Some(DecodedGeometry::LineString(line)) =
                    decode_wkb_inner(reader, depth + 1)?
                {
                    lines.push(line);
                }
            }
            if lines.is_empty() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::MultiLineString(lines)))
        }
        6 => {
            let num_polys = reader.read_u32(le)? as usize;
            if num_polys > reader.remaining() / 5 {
                return Err("WKB MultiPolygon count exceeds buffer".to_string());
            }
            let mut polys = Vec::with_capacity(num_polys);
            for _ in 0..num_polys {
                if let Some(DecodedGeometry::Polygon(rings)) = decode_wkb_inner(reader, depth + 1)?
                {
                    polys.push(rings);
                }
            }
            if polys.is_empty() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::MultiPolygon(polys)))
        }
        7 => {
            let num_geoms = reader.read_u32(le)? as usize;
            if num_geoms > reader.remaining() / 5 {
                return Err("WKB GeometryCollection count exceeds buffer".to_string());
            }
            let mut members = Vec::with_capacity(num_geoms);
            for _ in 0..num_geoms {
                if let Some(member) = decode_wkb_inner(reader, depth + 1)? {
                    members.push(member);
                }
            }
            if members.is_empty() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::GeometryCollection(members)))
        }
        _ => Err(format!("Unsupported WKB geometry type: {geom_type}")),
    }
}
