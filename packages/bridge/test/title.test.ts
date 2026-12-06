import { expect, test } from "bun:test";
import { sessionTitle } from "../src/index";

test("omp's generated titles pin the first one; later re-titles are ignored", () => {
  // Nothing yet: no name reported.
  expect(sessionTitle(undefined, undefined, false)).toBeUndefined();
  // omp has not named the session — an empty name does not pin.
  expect(sessionTitle(undefined, "", false)).toBeUndefined();
  // The first real name pins.
  expect(sessionTitle(undefined, "First title", false)).toBe("First title");
  // Once pinned, omp's later re-titles are ignored.
  expect(sessionTitle("First title", "A newer title", false)).toBe(
    "First title",
  );
  // A dropped name after pinning keeps the pin.
  expect(sessionTitle("First title", undefined, false)).toBe("First title");
});

test("a name the user gave shows as it is now, over the pin", () => {
  expect(sessionTitle("First title", "Renamed", true)).toBe("Renamed");
  expect(sessionTitle("Renamed", "Renamed again", true)).toBe("Renamed again");
  expect(sessionTitle("First title", undefined, true)).toBe("First title");
});
