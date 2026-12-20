# Hermes's message-bus tool mails the Hub's people as packages/client/src/tool.ts does (Can #36773): op=email with
# `to` (people by @id), `subject`, `message`, `files` and `idempotency_key` posts to the Hub's /api/email, and its answer
# names whom Gmail refused (Codex #36792).
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

PLUGIN = Path(__file__).resolve().parents[1] / 'packages/hermes-plugin/message-bus'
spec = importlib.util.spec_from_file_location('hermes_bus_email_under_test', PLUGIN / '__init__.py', submodule_search_locations=[str(PLUGIN)])
assert spec is not None and spec.loader is not None
bus = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bus
spec.loader.exec_module(bus)


class Context:
    def __init__(self):
        self.handler = None
    def get_config(self, key, default=None):
        return {'url': 'http://unused.invalid', 'name': 'fixture'}.get(key, default)
    def register_tool(self, **kwargs):
        if kwargs.get('name') == bus.SCHEMA['name']:
            self.handler = kwargs['handler']
    def register_hook(self, name, callback):
        pass


class Email(unittest.TestCase):
    def setUp(self):
        self.ctx = Context()
        with patch.object(bus.GatewayBridge, 'start', lambda bridge: None):
            bus.register(self.ctx)
        self.sent = []

    def run_email(self, args, answer):
        def request(_client, method, path, body=None, content_type='application/json'):
            self.sent.append((method, path, json.loads(body)))
            return answer

        def upload(_client, path):
            return {'id': 'f_' + Path(path).stem, 'name': Path(path).name}

        with patch.object(bus.BusClient, '_request', request), patch.object(bus.BusClient, 'upload', upload), \
                patch.object(bus.BusClient, 'my_id', lambda _client: 'owl'):
            return self.ctx.handler(args)

    def test_the_schema_offers_email_with_a_subject_and_a_key(self):
        properties = bus.SCHEMA['parameters']['properties']
        self.assertIn('email', properties['op']['enum'])
        self.assertIn('subject', properties)
        self.assertIn('idempotency_key', properties)

    def test_email_posts_the_people_subject_text_files_and_key_and_names_whom_gmail_refused(self):
        answer = {'state': 'sent', 'messageId': '<x@hilde-agent-hub>', 'to': ['can'], 'refused': ['carol'], 'notes': [41]}
        result = self.run_email({'op': 'email', 'to': '@{can,carol}', 'subject': 'Weekly numbers', 'message': 'The numbers are **up**.',
                                 'files': ['/tmp/chart.png'], 'idempotency_key': 'weekly-1'}, answer)
        self.assertEqual(self.sent, [('POST', '/api/email', {'from': 'owl', 'to': ['can', 'carol'], 'subject': 'Weekly numbers',
                                                             'text': 'The numbers are **up**.', 'fileIds': ['f_chart'], 'idempotencyKey': 'weekly-1'})])
        self.assertIn('Mailed @can: "Weekly numbers", 1 file: chart.png; @system noted it in your DM with each (#41).', result)
        self.assertIn('NOT MAILED: Gmail refused the address of @carol.', result)

    def test_an_unknown_send_says_it_may_have_gone_and_is_not_sent_again(self):
        answer = {'state': 'unknown', 'messageId': '', 'to': ['can'], 'refused': [], 'notes': [42], 'repeated': True}
        result = self.run_email({'op': 'email', 'to': '@can', 'subject': 'Weekly numbers', 'message': 'Up.', 'idempotency_key': 'k'}, answer)
        self.assertIn('may or may not have gone', result)
        self.assertIn('nothing was sent now', result)

    def test_email_without_a_subject_is_an_error_and_posts_nothing(self):
        with self.assertRaisesRegex(ValueError, 'email needs `to`'):
            self.run_email({'op': 'email', 'to': '@can', 'message': 'Up.'}, {})
        self.assertEqual(self.sent, [])


if __name__ == '__main__':
    unittest.main()
