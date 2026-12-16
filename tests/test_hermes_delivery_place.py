# Hermes formats deliveries itself (packages/hermes-plugin): like formatDelivery, it says under the header where the
# message is, project › room › thread › sub-thread with their titles (Ümit #31966), and nothing more when it is in none.
import importlib.util
from pathlib import Path
import sys
import unittest

PLUGIN = Path(__file__).resolve().parents[1] / 'packages/hermes-plugin/message-bus'
spec = importlib.util.spec_from_file_location('hermes_bus_place_under_test', PLUGIN / '__init__.py', submodule_search_locations=[str(PLUGIN)])
assert spec is not None and spec.loader is not None
bus = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bus
spec.loader.exec_module(bus)

ROOM = {'id': 'g_1', 'kind': 'project', 'name': 'ui', 'room': True, 'title': 'UI work', 'members': ['carol', 'hermes']}


def frame(where=None):
    message = {'seq': 12, 'from': 'carol', 'fromKind': 'human', 'conversationId': 'g_1', 'text': 'Shorter, please.', 'files': [], 'createdAt': 1_766_000_000_000, 'receipts': []}
    out = {'type': 'deliver', 'message': message, 'conversation': ROOM, 'replyTo': '#ui', 'wake': True}
    if where:
        out['where'] = where
    return out


class DeliveryPlaceTests(unittest.TestCase):
    def test_names_project_room_thread_and_sub_thread(self):
        text = bus.format_delivery(frame({
            'project': {'name': 'web', 'title': 'Web app'},
            'thread': {'root': 3, 'title': 'Release plan'},
            'subThread': {'root': 9},
        }), [], 'hermes')
        self.assertEqual(text.split('\n')[1], '(In @@web ("Web app") › #ui ("UI work") › thread #3 "Release plan" › sub-thread #9 (untitled).)')

    def test_nothing_more_when_in_no_project_or_thread(self):
        self.assertNotIn('(In ', bus.format_delivery(frame(), [], 'hermes'))


if __name__ == '__main__':
    unittest.main()
