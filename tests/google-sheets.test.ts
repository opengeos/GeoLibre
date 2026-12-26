import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { googleSheetsCsvUrl } from "../apps/geolibre-desktop/src/lib/google-sheets";

const ID = "1ExampleSheet_id-0123456789";
const SHEET = `https://docs.google.com/spreadsheets/d/${ID}`;
const PUBLISHED = "https://docs.google.com/spreadsheets/d/e/2PACX-1vExample_published-id";

describe("googleSheetsCsvUrl", () => {
  it("turns any page of a sheet into the CSV address", () => {
    for (const link of [
      SHEET,
      `${SHEET}/`,
      `${SHEET}/edit`,
      `${SHEET}/edit?usp=sharing`,
      `${SHEET}/view`,
      `${SHEET}/preview`,
      `${SHEET}/copy`,
      `${SHEET}/htmlview`,
      `https://docs.google.com/spreadsheets/u/0/d/${ID}/edit`,
      `https://docs.google.com/a/example.org/spreadsheets/d/${ID}/edit`,
      `http://docs.google.com/spreadsheets/d/${ID}/edit`,
      `  ${SHEET}/edit  `,
      // Addresses that answer with something other than rows.
      `${SHEET}/export?format=pdf`,
      `${SHEET}/export`,
    ]) {
      assert.equal(googleSheetsCsvUrl(link), `${SHEET}/export?format=csv`, link);
    }
  });

  it("keeps the tab the link points at", () => {
    const csv = `${SHEET}/export?format=csv&gid=42`;
    assert.equal(googleSheetsCsvUrl(`${SHEET}/edit#gid=42`), csv);
    assert.equal(googleSheetsCsvUrl(`${SHEET}/edit?gid=42`), csv);
    assert.equal(googleSheetsCsvUrl(`${SHEET}/edit?gid=42#gid=42`), csv);
    // The editor updates the fragment when another tab is opened.
    assert.equal(googleSheetsCsvUrl(`${SHEET}/edit?gid=7#gid=42`), csv);
    // A linked range would leave out the header row.
    assert.equal(googleSheetsCsvUrl(`${SHEET}/edit#gid=42&range=B5:C9`), csv);
    assert.equal(googleSheetsCsvUrl(`${SHEET}/export?format=tsv&gid=42`), csv);
    // Made by hand from the editor's link. A browser does not send the fragment.
    assert.equal(googleSheetsCsvUrl(`${SHEET}/export?format=csv#gid=42`), `${csv}#gid=42`);
    assert.equal(googleSheetsCsvUrl(`${SHEET}/edit#gid=two`), `${SHEET}/export?format=csv`);
  });

  it("passes on the key of an uploaded Excel file's link", () => {
    assert.equal(
      googleSheetsCsvUrl(`${SHEET}/edit?usp=sharing&resourcekey=0-exampleKey&rtpof=true&sd=true`),
      `${SHEET}/export?format=csv&resourcekey=0-exampleKey`,
    );
    // Links to form responses hold an empty one.
    assert.equal(
      googleSheetsCsvUrl(`${SHEET}/edit?resourcekey#gid=42`),
      `${SHEET}/export?format=csv&gid=42`,
    );
  });

  it("reads a sheet published to the web from its published address", () => {
    assert.equal(
      googleSheetsCsvUrl(`${PUBLISHED}/pubhtml`),
      `${PUBLISHED}/pub?single=true&output=csv`,
    );
    assert.equal(
      googleSheetsCsvUrl(`${PUBLISHED}/pubhtml?gid=42&single=true`),
      `${PUBLISHED}/pub?gid=42&single=true&output=csv`,
    );
    assert.equal(
      googleSheetsCsvUrl(`${PUBLISHED}/pub?gid=42&single=true&output=pdf`),
      `${PUBLISHED}/pub?gid=42&single=true&output=csv`,
    );
    assert.equal(
      googleSheetsCsvUrl(`${SHEET}/pubhtml?gid=42`),
      `${SHEET}/pub?gid=42&single=true&output=csv`,
    );
  });

  it("asks a chart query for its rows as CSV, with the tab and cells it picks", () => {
    assert.equal(
      googleSheetsCsvUrl(`${SHEET}/gviz/tq?tqx=out:json&sheet=Stations&range=A1:C9`),
      `${SHEET}/gviz/tq?tqx=out%3Acsv&sheet=Stations&range=A1%3AC9`,
    );
    assert.equal(
      googleSheetsCsvUrl(`${SHEET}/gviz/tq?gid=42`),
      `${SHEET}/gviz/tq?gid=42&tqx=out%3Acsv`,
    );
    assert.equal(
      googleSheetsCsvUrl(`${SHEET}/gviz/tq#gid=42`),
      `${SHEET}/gviz/tq?tqx=out%3Acsv&gid=42#gid=42`,
    );
    // An explicit `sheet` query parameter keeps precedence over a fragment `gid`.
    assert.equal(
      googleSheetsCsvUrl(`${SHEET}/gviz/tq?tqx=out:csv&sheet=Stations#gid=42`),
      `${SHEET}/gviz/tq?tqx=out:csv&sheet=Stations#gid=42`,
    );
  });

  it("leaves a link that already downloads the rows as it is", () => {
    for (const link of [
      `${SHEET}/export?format=csv&gid=42`,
      `${SHEET}/export?format=csv&gid=42#gid=7`,
      `${SHEET}/export?format=xlsx`,
      `${SHEET}/export?format=xlsx#gid=7`,
      `${PUBLISHED}/pub?gid=42&single=true&output=csv`,
      `${SHEET}/gviz/tq?tqx=out:csv&sheet=Stations&tq=select%20A%2CB`,
    ]) {
      assert.equal(googleSheetsCsvUrl(link), link);
    }
    assert.equal(
      googleSheetsCsvUrl(`http://docs.google.com/spreadsheets/d/${ID}/export?format=csv`),
      `${SHEET}/export?format=csv`,
    );
  });

  it("ignores everything that is not a sheet", () => {
    for (const link of [
      "",
      "not a url",
      "https://docs.google.com/spreadsheets/",
      "https://docs.google.com/spreadsheets/u/0/",
      `https://docs.google.com/document/d/${ID}/edit`,
      `https://docs.google.com/forms/d/${ID}/viewform`,
      `https://drive.google.com/file/d/${ID}/view`,
      `https://docs.google.com.example.org/spreadsheets/d/${ID}/edit`,
      `https://example.org/spreadsheets/d/${ID}/edit`,
      `ftp://docs.google.com/spreadsheets/d/${ID}/edit`,
    ]) {
      assert.equal(googleSheetsCsvUrl(link), null, link);
    }
  });
});
