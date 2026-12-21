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


def step(uses: str, claude_args: str | None = None, more: str = "") -> str:
    args = "" if claude_args is None else f"      with:\n        claude_args: '{claude_args}'\n"
    return f"    - uses: {uses}\n{args}{more}"


def takes(*names: str) -> str:
    return "inputs:\n" + "".join(f"  {name}: {{required: false}}\n" for name in names)


class LocalActions(unittest.TestCase):
    def check(self, actions: dict[str, str], runner="ubuntu-24.04-firewall", passes=""):
        """Checks a workflow whose one step uses the local action 'outer'."""
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            files = {
                ".github/workflows/w.yml": f"on: push\njobs:\n  j:\n    runs-on: {runner}\n"
                "    steps:\n      - uses: ./.github/actions/outer\n"
                + (f"        with: {{{passes}}}\n" if passes else ""),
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

    def assert_fails(self, result, text: str):
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn(text, result.stdout)

    def test_a_sign_in_two_actions_deep_is_found(self):
        inner = action("    - run: claude -p\n      env: {ANTHROPIC_FEDERATION_RULE_ID: x}\n")
        actions = {"outer": action(step("./.github/actions/inner")), "inner": inner}
        self.assert_fails(self.check(actions, runner="ubuntu-latest"), "runs-on")

    def test_an_unsafe_value_passed_as_an_input_fails(self):
        args = step(CLAUDE, "--permission-mode auto ${{ inputs.extra }}")
        model = step(CLAUDE, "--permission-mode auto", "        model: ${{ inputs.model }}\n")
        for inner, name, value, text in (
            (args, "extra", "--dangerously-skip-permissions", "--dangerously-skip-permissions"),
            (model, "model", "claude-3-5-sonnet-latest", "claude-3-5-sonnet-latest"),
        ):
            with self.subTest(name):
                actions = {"outer": action(inner, inputs=takes(name))}
                self.assert_fails(self.check(actions, passes=f"{name}: {value}"), text)

    def test_an_unsafe_default_of_an_input_fails(self):
        inputs = "inputs:\n  extra: {default: --dangerously-skip-permissions}\n"
        inner = step(CLAUDE, "--permission-mode auto ${{ inputs.extra }}")
        result = self.check({"outer": action(inner, inputs=inputs)})
        self.assert_fails(result, "--dangerously-skip-permissions")

    def test_an_input_the_check_cannot_work_out_fails(self):
        inner = step(CLAUDE, "--permission-mode auto ${{ inputs.a || inputs.b }}")
        result = self.check({"outer": action(inner, inputs=takes("a", "b"))})
        self.assert_fails(result, "cannot work out")

    def test_a_safe_value_passed_as_an_input_passes(self):
        inner = step(CLAUDE, "${{ inputs.args }}")
        result = self.check(
            {"outer": action(inner, inputs=takes("args"))}, passes="args: --permission-mode auto"
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_a_default_mode_set_inside_an_action_fails(self):
        writes = "    - run: echo defaultMode > .claude/settings.json\n"
        result = self.check({"outer": action(writes, step(CLAUDE, "--permission-mode auto"))})
        self.assert_fails(result, "defaultMode")

    def test_the_env_of_a_step_between_is_checked(self):
        env = "      env: {ANTHROPIC_MODEL: claude-opus-4-1}\n"
        result = self.check(
            {
                "outer": action(step("./.github/actions/inner", more=env)),
                "inner": action(step(CLAUDE, "--permission-mode auto")),
            }
        )
        self.assert_fails(result, "claude-opus-4-1")

    def test_an_action_that_takes_claude_args_is_checked_inside(self):
        inner = step(CLAUDE, "--dangerously-skip-permissions ${{ inputs.claude_args }}")
        result = self.check(
            {"outer": action(inner, inputs=takes("claude_args"))},
            passes="claude_args: --permission-mode auto",
        )
        self.assert_fails(result, "--dangerously-skip-permissions")

    def test_a_malformed_action_does_not_crash_the_check(self):
        for text in ("runs: composite\n", "runs: {steps: 5}\n", "inputs: 5\nruns: {}\n"):
            with self.subTest(text):
                self.assertNotIn("Traceback", self.check({"outer": text}).stderr)

    def test_an_action_without_claude_is_not_counted(self):
        result = self.check({"outer": action(step("actions/checkout@v4"))}, runner="ubuntu-latest")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("nothing to check", result.stdout)


if __name__ == "__main__":
    unittest.main()
