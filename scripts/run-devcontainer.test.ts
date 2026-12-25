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

// Runs in a folder of a made-up drive. "up" is what "devcontainer up"
// prints, "labels" the containers that docker finds by folder label.
function run({ up = "", upExit = 0, labels = {}, drive = "C", folder = "proj" }: { folder?: string; up?: string; upExit?: number; labels?: Record<string, string>; drive?: string }) {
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
    const command = `New-PSDrive -Name ${drive} -PSProvider FileSystem -Root '${dir}' | Out-Null; Set-Location ${drive}:/${folder}; & '${SCRIPT}' -Backend docker; exit $LASTEXITCODE`;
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

// A made-up drive is not what other programs see, so a label with its name is another folder's.
test("falls back to the label of the real folder", { skip }, () => {
  for (const drive of ["Proj", "P"]) {
    assert.equal(run({ up: "done\n", drive, labels: { "DIR/proj": "real" } }).used, "real", drive);
  }
  assert.equal(run({ drive: "P", folder: "", labels: { DIR: "root" } }).used, "root");
  const { status, used } = run({ drive: "P", labels: { "P:/proj": "other", "p:/proj": "other" } });
  assert.notEqual(status, 0);
  assert.equal(used, "");
});

// Real folders like these only exist on Windows, so this runs only the function.
test("looks for a folder with either case of its drive letter", { skip }, () => {
  const labelFolders = (folder: string) => {
    const command = `$ast = [Management.Automation.Language.Parser]::ParseFile('${SCRIPT}', [ref]$null, [ref]$null)
      . ([scriptblock]::Create($ast.Find({ $args[0].Name -eq 'Get-LabelFolder' }, $true).Extent.Text))
      Get-LabelFolder '${folder}'`;
    return spawnSync("pwsh", ["-NoProfile", "-Command", command], { encoding: "utf8" }).stdout.trim().split(/\r?\n/);
  };
  assert.deepEqual(labelFolders("C:\\proj"), ["c:\\proj", "C:\\proj"]);
  assert.deepEqual(labelFolders("c:\\proj"), ["c:\\proj"]);
  assert.deepEqual(labelFolders("C:\\"), ["c:\\", "C:\\"]);
  assert.deepEqual(labelFolders("\\\\server\\share\\proj"), ["\\\\server\\share\\proj"]);
  // devcontainer ends the name of a share itself with a backslash.
  assert.deepEqual(labelFolders("\\\\server\\share"), ["\\\\server\\share\\"]);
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
