//! DuckDB row and scalar value conversion to GeoJSON / JSON values.

use super::GEOMETRY_JSON_COLUMN;
use chrono::{Duration, NaiveDate, NaiveTime, SecondsFormat, TimeZone, Utc};
use duckdb::{
    types::{TimeUnit, Value, ValueRef},
    Row,
};
use serde_json::{json, Map};

pub(super) fn row_to_feature(
    row: &Row<'_>,
    column_names: &[String],
) -> Result<serde_json::Value, String> {
    let mut properties = Map::new();
    let mut geometry = serde_json::Value::Null;

    for (index, column_name) in column_names.iter().enumerate() {
        let value = row.get_ref(index).map_err(|error| {
            format!("Could not read native DuckDB column \"{column_name}\": {error}")
        })?;
        if column_name == GEOMETRY_JSON_COLUMN {
            geometry = match value {
                ValueRef::Null => serde_json::Value::Null,
                ValueRef::Text(bytes) => {
                    let text = std::str::from_utf8(bytes)
                        .map_err(|error| format!("Geometry GeoJSON was not UTF-8: {error}"))?;
                    serde_json::from_str(text)
                        .map_err(|error| format!("Geometry GeoJSON was invalid: {error}"))?
                }
                _ => serde_json::Value::Null,
            };
            continue;
        }
        if matches!(value, ValueRef::Blob(_)) {
            continue;
        }
        properties.insert(column_name.clone(), duckdb_value_to_json(&value.to_owned()));
    }

    Ok(json!({
        "type": "Feature",
        "geometry": geometry,
        "properties": properties,
    }))
}

pub(super) fn duckdb_value_to_json(value: &Value) -> serde_json::Value {
    match value {
        Value::Null => serde_json::Value::Null,
        Value::Boolean(value) => json!(value),
        Value::TinyInt(value) => json_number_or_string_i128(*value as i128),
        Value::SmallInt(value) => json_number_or_string_i128(*value as i128),
        Value::Int(value) => json_number_or_string_i128(*value as i128),
        Value::BigInt(value) => json_number_or_string_i128(*value as i128),
        Value::HugeInt(value) => json_number_or_string_i128(*value),
        Value::UTinyInt(value) => json_number_or_string_u128(*value as u128),
        Value::USmallInt(value) => json_number_or_string_u128(*value as u128),
        Value::UInt(value) => json_number_or_string_u128(*value as u128),
        Value::UBigInt(value) => json_number_or_string_u128(*value as u128),
        Value::Float(value) => json!(value),
        Value::Double(value) => json!(value),
        Value::Decimal(value) => json!(value.to_string()),
        Value::Timestamp(unit, value) => json!(format_timestamp(*unit, *value)),
        Value::Text(value) => json!(value),
        Value::Blob(_) => serde_json::Value::Null,
        Value::Date32(value) => json!(format_date32(*value)),
        Value::Time64(unit, value) => json!(format_time(*unit, *value)),
        Value::Interval {
            months,
            days,
            nanos,
        } => json!(format!("{months} months {days} days {nanos} ns")),
        Value::List(values) | Value::Array(values) => {
            serde_json::Value::Array(values.iter().map(duckdb_value_to_json).collect())
        }
        Value::Enum(value) => json!(value),
        Value::Struct(values) => {
            let mut object = Map::new();
            for (key, value) in values.iter() {
                object.insert(key.clone(), duckdb_value_to_json(value));
            }
            serde_json::Value::Object(object)
        }
        Value::Map(values) => {
            let mut object = Map::new();
            for (key, value) in values.iter() {
                object.insert(value_json_key(key), duckdb_value_to_json(value));
            }
            serde_json::Value::Object(object)
        }
        Value::Union(value) => duckdb_value_to_json(value),
        // `Value` is #[non_exhaustive] as of duckdb 1.10505.0, so a variant
        // added by a future crate release lands here: a null property, like
        // Blob above, rather than a compile break or a failed feature read.
        _ => serde_json::Value::Null,
    }
}

pub(super) fn json_number_or_string_i128(value: i128) -> serde_json::Value {
    const MIN_SAFE_INTEGER: i128 = -9_007_199_254_740_991;
    const MAX_SAFE_INTEGER: i128 = 9_007_199_254_740_991;
    if (MIN_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&value) {
        json!(value as i64)
    } else {
        json!(value.to_string())
    }
}

pub(super) fn json_number_or_string_u128(value: u128) -> serde_json::Value {
    const MAX_SAFE_INTEGER: u128 = 9_007_199_254_740_991;
    if value <= MAX_SAFE_INTEGER {
        json!(value as u64)
    } else {
        json!(value.to_string())
    }
}

pub(super) fn format_timestamp(unit: TimeUnit, value: i64) -> String {
    let micros = match unit {
        TimeUnit::Second => value.saturating_mul(1_000_000),
        TimeUnit::Millisecond => value.saturating_mul(1_000),
        TimeUnit::Microsecond => value,
        TimeUnit::Nanosecond => value / 1_000,
    };
    let seconds = micros.div_euclid(1_000_000);
    let nanos = (micros.rem_euclid(1_000_000) as u32).saturating_mul(1_000);
    Utc.timestamp_opt(seconds, nanos)
        .single()
        .map(|datetime| datetime.to_rfc3339_opts(SecondsFormat::Micros, true))
        .unwrap_or_else(|| format!("{micros}us since 1970-01-01T00:00:00Z"))
}

pub(super) fn format_date32(value: i32) -> String {
    NaiveDate::from_ymd_opt(1970, 1, 1)
        .and_then(|epoch| epoch.checked_add_signed(Duration::days(value as i64)))
        .map(|date| date.to_string())
        .unwrap_or_else(|| value.to_string())
}

pub(super) fn format_time(unit: TimeUnit, value: i64) -> String {
    let micros = match unit {
        TimeUnit::Second => value.saturating_mul(1_000_000),
        TimeUnit::Millisecond => value.saturating_mul(1_000),
        TimeUnit::Microsecond => value,
        TimeUnit::Nanosecond => value / 1_000,
    };
    let seconds = micros.div_euclid(1_000_000);
    let nanos = (micros.rem_euclid(1_000_000) as u32).saturating_mul(1_000);
    NaiveTime::from_num_seconds_from_midnight_opt(u32::try_from(seconds).unwrap_or(u32::MAX), nanos)
        .map(|time| time.format("%H:%M:%S%.6f").to_string())
        .unwrap_or_else(|| format!("{micros}us"))
}

pub(super) fn value_json_key(value: &Value) -> String {
    match duckdb_value_to_json(value) {
        serde_json::Value::String(value) => value,
        other => other.to_string(),
    }
}
