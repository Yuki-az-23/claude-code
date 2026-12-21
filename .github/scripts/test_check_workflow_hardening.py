"""Run with: python3 .github/scripts/test_check_workflow_hardening.py (needs PyYAML or yq)"""

import pathlib
import subprocess
import sys
import tempfile
import unittest

CHECK = pathlib.Path(__file__).with_name("check_workflow_hardening.py")
CLAUDE = "anthropics/claude-code-action@v1"


def action(*steps: str, inputs: str = "") -> str:
    return f"name: x\n{inputs}runs:\n  using: composite\n  steps:\n" + "".join(steps)


def step(uses: str, claude_args: str | None = None) -> str:
    args = "" if claude_args is None else f"      with:\n        claude_args: '{claude_args}'\n"
    return f"    - uses: {uses}\n{args}"


class LocalActions(unittest.TestCase):
    def check(self, actions: dict[str, str], runner="ubuntu-24.04-firewall"):
        """Checks a workflow whose one step uses the local action 'outer'."""
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            files = {
                ".github/workflows/w.yml": f"on: push\njobs:\n  j:\n    runs-on: {runner}\n"
                "    steps:\n      - uses: ./.github/actions/outer\n",
                ".github/egress-firewall.yaml": "mode: enforce\nallow: [api.anthropic.com]\n",
            }
            files |= {f".github/actions/{name}/action.yml": text for name, text in actions.items()}
            for name, text in files.items():
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding="utf-8")
            return subprocess.run(
                [sys.executable, str(CHECK)], cwd=root, capture_output=True, text=True
            )

    def test_skipped_permissions_inside_an_action_fail(self):
        result = self.check({"outer": action(step(CLAUDE, "--dangerously-skip-permissions"))})
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("--dangerously-skip-permissions", result.stdout)

    def test_the_firewall_runner_is_required_for_a_call_inside_an_action(self):
        safe = action(step(CLAUDE, "--permission-mode auto"))
        result = self.check({"outer": safe}, runner="ubuntu-latest")
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("runs-on", result.stdout)

    def test_a_call_two_actions_deep_is_checked(self):
        result = self.check(
            {"outer": action(step("./.github/actions/inner")), "inner": action(step(CLAUDE))}
        )
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("--permission-mode auto", result.stdout)

    def test_a_safe_call_inside_an_action_passes(self):
        result = self.check({"outer": action(step(CLAUDE, "--permission-mode auto"))})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("checked 1 job(s)", result.stdout)

    def test_actions_that_use_each_other_do_not_hang_the_check(self):
        result = self.check(
            {
                "outer": action(step("./.github/actions/inner")),
                "inner": action(step("./.github/actions/outer")),
            }
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_an_action_without_claude_is_not_counted(self):
        result = self.check({"outer": action(step("actions/checkout@v4"))}, runner="ubuntu-latest")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("nothing to check", result.stdout)


if __name__ == "__main__":
    unittest.main()
