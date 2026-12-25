// Runs Script/run_devcontainer_claude_code.ps1 with stand-in docker and
// devcontainer commands. Skipped where PowerShell 7 (pwsh) is not installed.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../Script/run_devcontainer_claude_code.ps1", import.meta.url));
const skip = spawnSync("pwsh", ["-v"]).error ? "pwsh is not installed" : false;

// Runs in the folder "proj" of a made-up drive. "up" is what "devcontainer up"
// prints, "labels" the containers that docker finds by folder label.
function run({ up = "", upExit = 0, labels = {}, drive = "C" }: { up?: string; upExit?: number; labels?: Record<string, string>; drive?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "run-devcontainer-"));
  try {
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "proj"));
    writeFileSync(join(dir, "up"), up);
    writeFileSync(join(dir, "used"), "");
    const cases = Object.entries(labels).map(([folder, id]) => `*"=${folder.replace("DIR", dir)}") echo ${id};;`);
    const commands = {
      devcontainer: `echo "Building the image" >&2; cat "${dir}/up"; exit ${upExit}`,
      docker: `case "$1" in ps) case "$3" in ${cases.join(" ")} esac;; exec) echo "$3" >> "${dir}/used";; esac`,
    };
    for (const [name, body] of Object.entries(commands)) {
      writeFileSync(join(dir, "bin", name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(dir, "bin", name), 0o755);
    }
    const command = `New-PSDrive -Name ${drive} -PSProvider FileSystem -Root '${dir}' | Out-Null; Set-Location ${drive}:/proj; & '${SCRIPT}' -Backend docker; exit $LASTEXITCODE`;
    const { status, stdout, stderr } = spawnSync("pwsh", ["-NoProfile", "-Command", command], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
    });
    return { status, used: readFileSync(join(dir, "used"), "utf8").trim(), output: stdout + stderr };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const STARTED = '{"outcome":"success","containerId":"started","remoteUser":"node"}\n';

test("opens the container that was just started, not another one for the folder", { skip }, () => {
  const { status, used } = run({ up: STARTED, labels: { "c:/proj": "other", "C:/proj": "started" } });
  assert.deepEqual({ status, used }, { status: 0, used: "started" });
});

test("finds the result after other lines", { skip }, () => {
  assert.equal(run({ up: `Building...\n{not json}\n${STARTED}` }).used, "started");
});

test("falls back to the folder label, with either case of the drive letter", { skip }, () => {
  assert.equal(run({ labels: { "c:/proj": "lower" } }).used, "lower");
  assert.equal(run({ up: "done\n", labels: { "C:/proj": "upper" } }).used, "upper");
});

test("falls back to the real folder on a drive that only PowerShell knows", { skip }, () => {
  for (const drive of ["Proj", "P"]) {
    assert.equal(run({ drive, labels: { "DIR/proj": "real" } }).used, "real", drive);
  }
});

test("shows devcontainer's progress", { skip }, () => {
  assert.match(run({ up: STARTED }).output, /Building the image/);
});

// devcontainer also names the container when a command in it failed.
test("shows what devcontainer printed when it fails, and does not open the container", { skip }, () => {
  const up = '{"outcome":"error","message":"no space left","containerId":"broken"}\n';
  const { status, used, output } = run({ up, upExit: 1 });
  assert.notEqual(status, 0);
  assert.equal(used, "");
  assert.match(output, /no space left/);
});
