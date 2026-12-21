import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVehicleId } from "./vehicleId.ts";

test("vehicle route IDs accept positive safe integers", () => {
  assert.equal(parseVehicleId("1"), 1);
  assert.equal(parseVehicleId("9007199254740991"), Number.MAX_SAFE_INTEGER);
});

test("vehicle route IDs reject invalid database keys", () => {
  for (const value of ["undefined", "NaN", "Infinity", "", "0", "-1", "1.5", "9007199254740992"]) {
    assert.equal(parseVehicleId(value), null, value);
  }
});
