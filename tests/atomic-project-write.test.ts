import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isAtomicProjectWriteCandidate,
  isCommandUnavailableError,
  isWriteRefusedError,
  writeProjectTextFile,
  type ProjectWriteIo,
} from "../apps/geolibre-desktop/src/lib/file-io/atomic-project-write";

function fakeIo(invokeImpl: ProjectWriteIo["invoke"]) {
  const invoked: Array<{ command: string; args: Record<string, unknown> }> = [];
  const written: Array<[string, string]> = [];
  const warnings: string[] = [];
  const io: ProjectWriteIo = {
    invoke: (command, args) => {
      invoked.push({ command, args });
      return invokeImpl(command, args);
    },
    writeTextFile: async (path, content) => {
      written.push([path, content]);
    },
    warn: (message) => {
      warnings.push(message);
    },
  };
  return { io, invoked, written, warnings };
}

const PROJECT = '{"version":"0.2.0","projectName":"Sample","layers":[]}';

describe("atomic project write", () => {
  it("recognises absolute local paths and nothing else", () => {
    assert.equal(isAtomicProjectWriteCandidate("/Users/me/sample.geolibre.json"), true);
    assert.equal(isAtomicProjectWriteCandidate("C:\\gis\\sample.geolibre"), true);
    assert.equal(isAtomicProjectWriteCandidate("D:/gis/sample.geolibre"), true);
    assert.equal(
      isAtomicProjectWriteCandidate("content://com.android.providers/document/1"),
      false,
    );
    assert.equal(isAtomicProjectWriteCandidate("https://example.com/p.geolibre"), false);
    assert.equal(isAtomicProjectWriteCandidate("sample.geolibre"), false);
    assert.equal(isAtomicProjectWriteCandidate(""), false);
  });

  it("uses the atomic command for local paths and never touches the plain writer", async () => {
    const { io, invoked, written } = fakeIo(async () => undefined);
    const mode = await writeProjectTextFile("/data/sample.geolibre.json", PROJECT, io);
    assert.equal(mode, "atomic");
    assert.deepEqual(invoked, [
      {
        command: "write_project_file",
        args: { path: "/data/sample.geolibre.json", contents: PROJECT },
      },
    ]);
    assert.deepEqual(written, []);
  });

  it("writes Android content URIs directly without trying the command", async () => {
    const { io, invoked, written } = fakeIo(async () => undefined);
    const uri =
      "content://com.android.externalstorage.documents/document/primary%3Asample.geolibre";
    assert.equal(await writeProjectTextFile(uri, PROJECT, io), "direct");
    assert.equal(invoked.length, 0);
    assert.deepEqual(written, [[uri, PROJECT]]);
  });

  it("falls back to the plain write when the binary lacks the command", async () => {
    const { io, written, warnings } = fakeIo(async () => {
      throw new Error("Command write_project_file not found");
    });
    assert.equal(await writeProjectTextFile("/data/p.geolibre", PROJECT, io), "direct");
    assert.deepEqual(written, [["/data/p.geolibre", PROJECT]]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unavailable/);
  });

  it("propagates a guard refusal and I/O errors without a second, plain write", async () => {
    const refused = fakeIo(async () => {
      throw 'Refusing to write "/data/p.geolibre": resolves to a network path';
    });
    await assert.rejects(
      writeProjectTextFile("/data/p.geolibre", PROJECT, refused.io),
      /Refusing to write/,
    );
    assert.equal(refused.written.length, 0, "the guard's decision is not undone by a plain write");
    assert.equal(refused.warnings.length, 0);

    const failed = fakeIo(async () => {
      throw new Error("Could not save project: No space left on device (os error 28)");
    });
    await assert.rejects(
      writeProjectTextFile("/data/p.geolibre", PROJECT, failed.io),
      /No space left/,
    );
    assert.equal(failed.written.length, 0, "no second attempt that could truncate the file");
  });

  it("classifies errors by their wording", () => {
    assert.equal(
      isCommandUnavailableError(new Error("Command write_project_file not found")),
      true,
    );
    assert.equal(
      isCommandUnavailableError(
        "write_project_file not allowed. Permissions associated with this command: ...",
      ),
      true,
    );
    assert.equal(isCommandUnavailableError(new Error("Could not save project: disk full")), false);
    assert.equal(isWriteRefusedError('Refusing to write "/x": not a file'), true);
    assert.equal(isWriteRefusedError(new Error("Could not save project: boom")), false);
  });
});
