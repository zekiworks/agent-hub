# Hermes's message-bus tool sets up scheduled work for its agent itself as packages/client/src/tool.ts does (Can #50534):
# op=scheduled lists or sets up, op=unschedule deletes.
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

PLUGIN = Path(__file__).resolve().parents[1] / 'packages/hermes-plugin/message-bus'
spec = importlib.util.spec_from_file_location('hermes_bus_scheduled_under_test', PLUGIN / '__init__.py', submodule_search_locations=[str(PLUGIN)])
assert spec is not None and spec.loader is not None
bus = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bus
spec.loader.exec_module(bus)

SET = {'id': 3, 'when': 'Mon 09:00 (Europe/Berlin)', 'owner': 'owl', 'assignee': 'owl', 'text': 'Make the release', 'nextAt': 1798963200000}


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


class Scheduled(unittest.TestCase):
    def setUp(self):
        self.ctx = Context()
        with patch.object(bus.GatewayBridge, 'start', lambda bridge: None):
            bus.register(self.ctx)
        self.sent = []

    def run_tool(self, args, listed=()):
        def request(_client, method, path, body=None, content_type='application/json'):
            self.sent.append((method, path, json.loads(body)))
            return {'scheduled': SET}

        def get(_client, path, params=None):
            return {'scheduled': list(listed)} if path.endswith('/scheduled') else {'message': {'conversationId': 'g_lab'}}

        with patch.object(bus.BusClient, '_request', request), patch.object(bus.BusClient, 'get', get), \
                patch.object(bus.BusClient, 'my_id', lambda _client: 'owl'):
            return self.ctx.handler(args)

    def test_it_sets_up_work_for_itself_and_says_when_it_runs(self):
        result = self.run_tool({'op': 'scheduled', 'message_id': 7, 'message': 'Make the release', 'days': ['mon', 'Sunday'], 'time': '09:00', 'time_zone': 'Europe/Berlin'})
        self.assertEqual(self.sent, [('POST', '/api/scheduled', {'from': 'owl', 'conversationId': 'g_lab', 'text': 'Make the release', 'days': [1, 0], 'time': '09:00', 'timeZone': 'Europe/Berlin'})])
        self.assertIn('3 · Mon 09:00 (Europe/Berlin) → @owl, set up by itself, next run 2027-01-03 08:00 UTC: Make the release', result)

    def test_it_lists_what_is_there_and_deletes_its_own(self):
        paused = {**SET, 'id': 4, 'owner': 'can', 'nextAt': None, 'pausedBy': 'can'}
        result = self.run_tool({'op': 'scheduled', 'message_id': 7}, [SET, paused])
        self.assertIn('4 · Mon 09:00 (Europe/Berlin) → @owl, from @can, paused by @can: Make the release', result)
        self.assertIn('Nothing is scheduled', self.run_tool({'op': 'scheduled', 'message_id': 7}))
        self.assertIn('Scheduled task 3 is deleted', self.run_tool({'op': 'unschedule', 'scheduled_id': 3}))
        self.assertEqual(self.sent, [('POST', '/api/scheduled/3/delete', {'from': 'owl'})])


if __name__ == '__main__':
    unittest.main()
