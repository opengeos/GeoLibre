import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeXmlEntities, parseS3ListObjects } from "@geolibre/core";

describe("decodeXmlEntities", () => {
  it("decodes the predefined entities and character references", () => {
    assert.equal(
      decodeXmlEntities("&lt;a b=&quot;1&quot;&gt; &amp; &apos;c&apos;"),
      `<a b="1"> & 'c'`,
    );
    assert.equal(decodeXmlEntities("&#65;&#x42;&#X1F30D;"), "AB\u{1f30d}");
  });

  it("decodes each reference once", () => {
    assert.equal(
      decodeXmlEntities("&amp;lt; &amp;#65; &#38;amp; &#x26;lt;"),
      "&lt; &#65; &amp; &lt;",
    );
  });

  it("leaves what it does not know as written", () => {
    const raw = "&#1114112; &#x110000; &#99999999999; &nbsp; &AMP; &#; &#x; & b &constructor;";
    assert.equal(decodeXmlEntities(raw), raw);
  });

  it("reads an S3 key holding an escaped entity", () => {
    const page = parseS3ListObjects(
      "<ListBucketResult><Contents><Key>a&#38;amp;b.tif</Key><Size>1</Size></Contents></ListBucketResult>",
    );
    assert.equal(page.objects[0].key, "a&amp;b.tif");
  });
});
