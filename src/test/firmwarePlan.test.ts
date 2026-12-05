import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "node:path";
import { FirmwareData, buildChoices, chipLine, confirmMessage, errorText, flashArgs, mpywbEnv, stepsIn } from "../firmwarePlan";

const data: FirmwareData = {
  port: "/dev/cu.usbmodem101",
  chip: { chip: "ESP32-S3", model: "ESP32-S3", flash_mb: 4, psram_mb: 2 },
  current: "MicroPython 1.24.1 on Generic ESP32S3 module with ESP32S3",
  files: ["/app.py", "/lib/x.py"],
  board: "ESP32_GENERIC_S3",
  name: "ESP32_GENERIC_S3",
  fits: { name: "ESP32_GENERIC_S3", variant: "", date: "20260824", version: "v1.29.0", url: "https://micropython.org/x.bin" },
  why: "quad PSRAM inside the chip (2 MB)",
  notes: [],
  offset: "0",
  up_to_date: false,
  others: { "ESP32_GENERIC_S3-SPIRAM_OCT": "v1.29.0", "ESP32_GENERIC_S3-FLASH_4M": "v1.25.0" },
  unsupported: null,
};

test("the build that fits comes first, then the other variants", () => {
  const c = buildChoices(data);
  assert.deepEqual(c.map(x => x.build), ["ESP32_GENERIC_S3", "ESP32_GENERIC_S3-FLASH_4M", "ESP32_GENERIC_S3-SPIRAM_OCT"]);
  assert.match(c[0].description, /v1\.29\.0 · recommended/);
  assert.match(buildChoices({ ...data, up_to_date: true })[0].description, /already installed/);
  assert.deepEqual(buildChoices({ ...data, fits: null, others: {} }), []);
});

test("the dialog says what is erased and where the files go", () => {
  const m = confirmMessage(data, buildChoices(data)[0], ".mpy-workbench/backups");
  assert.equal(m.message, "Erase the board and install MicroPython v1.29.0 (ESP32_GENERIC_S3)?");
  assert.match(m.detail, /ESP32-S3, 4 MB flash, 2 MB PSRAM on \/dev\/cu\.usbmodem101/);
  assert.match(m.detail, /2 file\(s\) are copied to \.mpy-workbench\/backups/);
  assert.match(m.detail, /can't be undone/);
  assert.doesNotMatch(confirmMessage({ ...data, files: [] }, buildChoices(data)[0], "b").detail, /copied/);
  assert.equal(chipLine({ ...data, chip: { chip: "ESP32-C3", model: "ESP32-C3", flash_mb: 4 } }), "ESP32-C3, 4 MB flash");
});

test("runs the plugin's code from the extension, with progress and no shared link", () => {
  const env = mpywbEnv({ PATH: "/bin" }, "/ext", "/proj");
  assert.equal(env.PYTHONPATH, path.join("/ext", "plugin"));
  assert.equal(env.CLAUDE_PROJECT_DIR, "/proj");
  assert.equal(env.MPYWB_PROGRESS, "1");
  assert.equal(env.MPYWB_USE_LINK, "0");
  assert.deepEqual(flashArgs("/dev/x", "ESP32_GENERIC_C3", "v1.29.0"),
    ["-m", "mpywb.cli", "--port", "/dev/x", "flash", "ESP32_GENERIC_C3", "--version", "v1.29.0", "--yes"]);
});

test("progress lines and errors from mpywb", () => {
  assert.deepEqual(stepsIn("MPYWB_STEP:Erasing the flash\nother\r\nMPYWB_STEP:Writing MicroPython v1.29.0\n"), ["Erasing the flash", "Writing MicroPython v1.29.0"]);
  const err = "MPYWB_STEP:Reading the chip with esptool\nmpywb: esptool could not use the board on /dev/x:\nFailed to connect\n" +
    "The board did not go into its download mode by itself. Ask the user to hold the BOOT button, press RESET.";
  assert.equal(errorText(err), "esptool could not use the board on /dev/x:\nFailed to connect\n" +
    "The board did not go into its download mode by itself. hold the BOOT button, press RESET.");
});
