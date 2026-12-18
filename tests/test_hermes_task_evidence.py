# Hermes's message-bus tool sends an approval's evidence as packages/client/src/tool.ts does (Ümit #33337): `bug`,
# `repo` and `commit` together, the tests with them; given in part, an error rather than an approval tied to nothing.
# A verdict on a bug's commit (op=review, Codex #33439) goes to the same route as the TypeScript tool's.
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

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


class Context:
    def __init__(self):
        self.handler = None
    def get_config(self, key, default=None):
        return {'url': 'http://unused.invalid', 'name': 'fixture'}.get(key, default)
    def register_tool(self, **kwargs):
        self.handler = kwargs['handler']
    def register_hook(self, name, callback):
        pass


class Review(unittest.TestCase):
    def test_review_posts_the_verdict_and_says_when_it_repeats_one(self):
        ctx = Context()
        with patch.object(bus.GatewayBridge, 'start', lambda bridge: None):
            bus.register(ctx)
        sent = []
        answers = iter([{'posted': True}, {'posted': False}])

        def request(_client, method, path, body=None, content_type='application/json'):
            sent.append((method, path, json.loads(body)))
            return next(answers)

        args = {'op': 'review', 'message_id': 812, 'repo': 'acme/shop', 'commit': SHA, 'verdict': 'changes', 'reason': 'Bundles'}
        with patch.object(bus.BusClient, '_request', request), patch.object(bus.BusClient, 'my_id', lambda _client: 'owl'):
            self.assertIn('is posted to bug #812', ctx.handler(args))
            self.assertIn('nothing was posted', ctx.handler(args))
            with self.assertRaisesRegex(ValueError, 'review needs'):
                ctx.handler({'op': 'review', 'message_id': 812, 'repo': 'acme/shop', 'commit': SHA})
        self.assertEqual(sent[0], ('POST', '/api/bugs/812/reviews',
                                   {'from': 'owl', 'repo': 'acme/shop', 'commit': SHA, 'verdict': 'changes', 'reason': 'Bundles'}))


if __name__ == '__main__':
    unittest.main()
