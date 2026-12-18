# Hermes's message-bus tool sends an approval's evidence as packages/client/src/tool.ts does (Ümit #33337): `bug`,
# `repo` and `commit` together, the tests with them; given in part, an error rather than an approval tied to nothing.
import importlib.util
from pathlib import Path
import sys
import unittest

PLUGIN = Path(__file__).resolve().parents[1] / 'packages/hermes-plugin/message-bus'
spec = importlib.util.spec_from_file_location('hermes_bus_evidence_under_test', PLUGIN / '__init__.py', submodule_search_locations=[str(PLUGIN)])
assert spec is not None and spec.loader is not None
bus = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bus
spec.loader.exec_module(bus)

SHA = 'a' * 40


class TaskEvidence(unittest.TestCase):
    def test_bug_repo_commit_and_tests_become_the_evidence(self):
        task = bus.task_of({'task': 'approval', 'assignees': ['maya'], 'bug': 812, 'repo': 'acme/shop', 'commit': SHA,
                            'tests_command': 'bun test', 'tests_passed': 113, 'tests_failed': 0})
        self.assertEqual(task, {'type': 'approval', 'assignees': ['maya'], 'evidence': {
            'bug': 812, 'repo': 'acme/shop', 'commit': SHA, 'tests': {'command': 'bun test', 'passed': 113, 'failed': 0}}})

    def test_none_given_is_a_plain_task(self):
        self.assertEqual(bus.task_of({'task': 'approval'}), {'type': 'approval'})

    def test_part_of_it_is_an_error(self):
        with self.assertRaisesRegex(ValueError, 'needs `bug`, `repo` and `commit` together'):
            bus.task_of({'task': 'approval', 'bug': 812, 'commit': SHA})
        with self.assertRaisesRegex(ValueError, 'Tests need'):
            bus.task_of({'task': 'approval', 'bug': 812, 'repo': 'acme/shop', 'commit': SHA, 'tests_passed': 3})


if __name__ == '__main__':
    unittest.main()
