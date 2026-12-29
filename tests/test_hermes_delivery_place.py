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

    def test_a_line_of_a_call_asks_for_an_answer_now_that_is_heard(self):
        # Call #47721: @zeki took a call for written messages, and told a person who heard nothing that it only writes.
        said = frame()
        said['message'] |= {'from': 'system', 'fromKind': 'agent', 'systemSource': 'call', 'text': 'call> 🎙 carol: Hermes, can you hear me?', 'wake': ['hermes']}
        text = bus.format_delivery(said, [], 'hermes')
        self.assertIn('live call you are in', text)
        self.assertIn('hear it read aloud', text)
        self.assertNotIn('hear it read aloud', bus.format_delivery(said | {'wake': False}, [], 'hermes'))

    def test_nothing_more_when_in_no_project_or_thread(self):
        self.assertNotIn('(In ', bus.format_delivery(frame(), [], 'hermes'))

    # Ümit #35075: like misplacedLine, a message that may be in the wrong place says so under where it is, without
    # saying where its writer usually sends it (Codex #35131: everyone who reads it gets this).
    def test_says_when_it_may_be_in_the_wrong_place(self):
        out = frame({'thread': {'root': 3, 'title': 'v3'}})
        out['message']['misplaced'] = {'header': 'v3 room', 'from': 'umit'}
        self.assertEqual(
            bus.format_delivery(out, [], 'hermes').split('\n')[2],
            '⚠ This message begins "v3 room", which @umit usually sends somewhere else: it may be in the wrong place. '
            'Ask @umit before acting on it here.',
        )
        out['message']['misplaced']['seq'] = 7
        self.assertIn('⚠ This answers #7 from @umit. It begins "v3 room"', bus.format_delivery(out, [], 'hermes'))

    # Can #41188: like bugTitle, a bug's title that its text does not begin with comes before the text.
    def test_says_a_bugs_title_its_text_does_not(self):
        out = frame()
        out['message'].update(threadTitle='Buttons are too long', task={'type': 'bug', 'assignees': [], 'bug': {'priority': 'P2', 'status': 'open'}})
        self.assertIn('\n(Bug: "Buttons are too long")\nShorter, please.\n', bus.format_delivery(out, [], 'hermes'))
        self.assertIn('\n  (Bug: "Buttons are too long")\n  Shorter, please.', bus.format_read_message(out['message'], {'g_1': ROOM}, 3000))
        out['message']['text'] = 'Buttons are too long\n\nOn every page.'
        self.assertNotIn('(Bug: "', bus.format_delivery(out, [], 'hermes'))


if __name__ == '__main__':
    unittest.main()
