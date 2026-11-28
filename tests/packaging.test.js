import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("release packaging requires an explicit Developer ID Application identity", () => {
  const script = fileURLToPath(new URL("../scripts/package-app.sh", import.meta.url));
  for (const identity of ["", "-", "Apple Development: Test"]) {
    const result = spawnSync(script, ["--developer-id"], {
      env: { ...process.env, DEVELOPER_ID_APPLICATION: identity },
      encoding: "utf8",
    });
    assert.equal(result.status, 64);
    assert.match(result.stderr, /Developer ID Application|DEVELOPER_ID_APPLICATION/);
  }
});
