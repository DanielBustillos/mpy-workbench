import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  dedupeCandidates, fallbackPythonPaths, isExternallyManagedError,
  isMissingMpremoteError, isVersionAtLeast, parseMpremoteVersion
} from "../pythonCandidates";

test("macOS fallbacks look in conda/pyenv before system Pythons", () => {
  const list = fallbackPythonPaths("darwin", { HOME: "/Users/dan" });
  const conda = list.indexOf("/Users/dan/miniconda3/bin/python3");
  const brew = list.indexOf("/opt/homebrew/bin/python3");
  assert.ok(conda >= 0 && brew >= 0 && conda < brew, list.join("\n"));
  assert.ok(list.includes("/Users/dan/.pyenv/shims/python3"));
});

test("an active conda environment goes first", () => {
  const list = fallbackPythonPaths("linux", { HOME: "/home/u", CONDA_PREFIX: "/home/u/envs/esp" });
  assert.equal(list[0], "/home/u/envs/esp/bin/python3");
});

test("Windows fallbacks include the py launcher", () => {
  const list = fallbackPythonPaths("win32", { USERPROFILE: "C:\\Users\\dan", LOCALAPPDATA: "C:\\Users\\dan\\AppData\\Local" });
  assert.ok(list.includes("py"));
  assert.ok(list.includes("C:\\Users\\dan\\miniconda3\\python.exe"));
});

test("version parsing and comparison", () => {
  assert.deepEqual(parseMpremoteVersion("mpremote 1.29.0"), [1, 29, 0]);
  assert.equal(parseMpremoteVersion("nothing"), null);
  assert.ok(isVersionAtLeast([1, 26, 0], [1, 26, 0]));
  assert.ok(isVersionAtLeast([2, 0, 0], [1, 26, 0]));
  assert.ok(!isVersionAtLeast([1, 24, 1], [1, 26, 0]));
});

test("recognizes pip and import errors", () => {
  assert.ok(isExternallyManagedError("error: externally-managed-environment\n× This environment is externally managed"));
  assert.ok(!isExternallyManagedError("ERROR: Could not find a version"));
  assert.ok(isMissingMpremoteError("/usr/bin/python3: No module named mpremote"));
  assert.ok(isMissingMpremoteError("ModuleNotFoundError: No module named 'mpremote'"));
});

test("dedupe keeps the first occurrence", () => {
  const out = dedupeCandidates([
    { path: "python3", source: "Python extension" },
    { path: "python3", source: "common location" },
    { path: "", source: "common location" }
  ]);
  assert.deepEqual(out, [{ path: "python3", source: "Python extension" }]);
});
