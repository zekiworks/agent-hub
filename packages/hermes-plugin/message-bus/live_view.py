"""Best-effort, bounded Hermes telemetry. Never injects context or changes execution."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import json
import threading
import time
from typing import Any


class LiveView:
    STATUS_SECONDS = .25
    FLUSH_SECONDS = .3
    KEEP = 60
    # A turn with no hook event and no running tool for this long is taken as ended: Hermes does not always fire
    # on_session_end, and the agent then showed busy for hours (zeki 03:30–08:30, personal-assistant #20459).
    # Model calls stream deltas or end well within it; a running tool keeps its turn, but not for ever: a tool whose
    # end hook never came would otherwise keep the agent busy for good (Codex #33276).
    STALE_TURN_SECONDS = 30 * 60
    STALE_TOOL_SECONDS = 6 * 3600
    MAX_TEXT = 20000

    def __init__(self, chat_session=lambda: None) -> None:
        # The session the Hub's deliveries go to (the bridge's session_key), or None while unknown. Only its turns make
        # the agent busy on the Hub: cron jobs and other sessions of the gateway are work, not a busy chat (zeki ran
        # cron turns 97 of 120 minutes and showed busy while its chat answered at once, Can #33269). Their turns still
        # show in Live View.
        self._chat_session = chat_session
        self._chat_id: str | None = None
        self._lock = threading.RLock()
        self._loop = None
        self._ws = None
        self._generation = 0
        self._status_timer = None
        self._activity_timer = None
        self._watching = False
        self._watch_generation = 0
        self._entries: OrderedDict[str, dict] = OrderedDict()
        self._changed: set[str] = set()
        self._turns: set[tuple[str, str]] = set()
        self._chat: set[tuple[str, str]] = set()  # the turns of `_turns` that count for busy, decided at their start
        self._heard: dict[tuple[str, str], float] = {}  # turn → monotonic time of its latest hook event
        self._clock = time.monotonic
        self._tools: OrderedDict[str, dict] = OrderedDict()
        self._assistant_by_turn: dict[tuple[str, str], str] = {}
        self._activity: dict[tuple[str, str], str] = {}
        self._serial = 0
        self._since = self._now()

    @staticmethod
    def _now() -> int:
        return int(time.time() * 1000)

    def attach(self, loop, ws) -> None:
        with self._lock:
            self._generation += 1
            self._loop, self._ws = loop, ws
            self._status_timer = self._activity_timer = None
            self._watching = False
            self._watch_generation += 1
            self._schedule_status(0)

    def detach(self, ws=None) -> None:
        with self._lock:
            if ws is not None and self._ws is not ws:
                return
            self._generation += 1
            self._ws = None
            self._status_timer = self._activity_timer = None
            self._watching = False
            self._watch_generation += 1
            self._changed.clear()

    def _schedule_status(self, delay=STATUS_SECONDS) -> None:
        loop, generation = self._loop, self._generation
        if loop is None or self._ws is None:
            return
        try:
            loop.call_soon_threadsafe(self._arm_status, generation, delay)
        except RuntimeError:
            pass  # closing loop: telemetry must never break the owner

    def _arm_status(self, generation, delay) -> None:
        with self._lock:
            if generation != self._generation or self._ws is None or self._loop is None or self._status_timer is not None:
                return
            self._status_timer = self._loop.call_later(delay, self._flush_status, generation)

    def _flush_status(self, generation) -> None:
        with self._lock:
            if generation != self._generation or self._loop is None:
                return
            self._status_timer = None
            busy = bool(self._chat)
            frame = {'type': 'status', 'status': {'state': 'busy' if busy else 'idle', 'since': self._since}}
            tool = next((t for t in self._tools.values() if t['scope'] in self._chat), None) if busy else None
            if tool:
                frame['status'].update(tool=tool['name'], toolSince=tool['at'])
            activity = [text for key, text in self._activity.items() if key in self._chat] if busy else []
            if activity:
                frame['status']['activity'] = activity[-1]
            self._loop.create_task(self._send(frame, generation))

    async def _send(self, frame: dict, generation: int, watch_generation=None) -> None:
        with self._lock:
            if generation != self._generation or self._ws is None:
                return
            if frame['type'] == 'activity' and (not self._watching or watch_generation != self._watch_generation):
                return
            ws = self._ws
        try:
            async with asyncio.timeout(1):
                await ws.send(json.dumps(frame))
        except Exception:
            pass  # observational failure never drops or retries message deliveries

    def _touch(self, scope) -> None:
        self._heard[scope] = self._clock()

    def _counts(self, session_id) -> bool:
        """Whether a turn of `session_id` makes the agent busy: one of the chat session, or any while that is unknown.
        The chat session's id is kept once known, so a moment without sessions.json changes nothing."""
        try:
            current = self._chat_session()
        except Exception:
            current = None
        if current:
            self._chat_id = current
        return self._chat_id is None or session_id == self._chat_id

    def pre_llm_call(self, session_id='', turn_id='', parent_session_id='', **kwargs: Any) -> None:
        if parent_session_id:
            return
        with self._lock:
            key = (session_id, turn_id)
            self._turns.add(key)
            if key not in self._chat and self._counts(session_id):
                if not self._chat:
                    self._since = self._now()
                self._chat.add(key)
            self._touch(key)
            self._schedule_status()
            text = self._text(kwargs.get('user_message'))
            if text.strip():
                self._upsert({'id': self._id('u', session_id, turn_id), 'at': self._now(), 'kind': 'user', 'text': text})

    def on_session_end(self, session_id='', turn_id='', **kwargs: Any) -> None:
        with self._lock:
            self._end((session_id, turn_id))

    def expire_stale(self) -> None:
        """Ends turns silent for STALE_TURN_SECONDS with no tool running, or for STALE_TOOL_SECONDS with one (their end
        hooks never came)."""
        with self._lock:
            now = self._clock()
            running = {tool['scope'] for tool in self._tools.values()}
            for key in list(self._turns):
                silent = now - self._heard.get(key, now)
                if silent > (self.STALE_TOOL_SECONDS if key in running else self.STALE_TURN_SECONDS):
                    self._end(key, 'Turn ended without a word from Hermes; no tool completion was observed.')

    def _end(self, key, unfinished='Turn ended before tool completion was observed.') -> None:
        if key not in self._turns:
            return
        self._turns.remove(key)
        chat = key in self._chat
        self._chat.discard(key)
        self._heard.pop(key, None)
        assistant = self._entries.get(self._assistant_by_turn.pop(key, ''), {})
        if assistant and not assistant.get('done'):
            self._upsert({**assistant, 'done': True})
        self._activity.pop(key, None)
        for call, tool in list(self._tools.items()):
            if tool['scope'] == key:
                self._tools.pop(call)
                entry = self._entries.get(call)
                if entry:
                    self._upsert({**entry, 'state': 'error', 'output': entry['output'] or unfinished})
        if chat and not self._chat:
            self._since = self._now()
        self._schedule_status()

    @classmethod
    def _text(cls, value, limit=MAX_TEXT) -> str:
        if isinstance(value, list):
            value = '\n'.join(b.get('text', '') for b in value if isinstance(b, dict) and isinstance(b.get('text'), str))
        if not isinstance(value, str):
            return ''
        return value if len(value) <= limit else value[:limit - 1] + '…'

    @staticmethod
    def _id(kind, session, turn, iteration=None) -> str:
        return kind + ':' + json.dumps([session, turn, iteration], separators=(',', ':'))

    def set_watching(self, on: bool) -> None:
        with self._lock:
            self._watching = on is True
            self._watch_generation += 1
            self._changed.clear()
            self._activity_timer = None
            if self._watching and self._loop is not None and self._ws is not None:
                generation, watch = self._generation, self._watch_generation
                self._loop.call_soon_threadsafe(self._replay, generation, watch)

    def _replay(self, generation, watch) -> None:
        with self._lock:
            if generation != self._generation or watch != self._watch_generation or not self._watching or self._loop is None:
                return
            frame = {'type': 'activity', 'events': list(self._entries.values()), 'replay': True}
            self._loop.create_task(self._send(frame, generation, watch))

    def _upsert(self, entry: dict) -> None:
        self._entries[entry['id']] = entry
        while len(self._entries) > self.KEEP:
            key, _ = self._entries.popitem(last=False)
            self._changed.discard(key)
        if not self._watching or self._loop is None or self._ws is None:
            return
        self._changed.add(entry['id'])
        try:
            self._loop.call_soon_threadsafe(self._arm_activity, self._generation, self._watch_generation)
        except RuntimeError:
            pass

    def _arm_activity(self, generation, watch) -> None:
        with self._lock:
            if generation != self._generation or watch != self._watch_generation or not self._watching or self._loop is None or self._activity_timer is not None:
                return
            self._activity_timer = self._loop.call_later(self.FLUSH_SECONDS, self._flush_activity, generation, watch)

    def _flush_activity(self, generation, watch) -> None:
        with self._lock:
            if generation != self._generation or watch != self._watch_generation or not self._watching or self._loop is None:
                return
            self._activity_timer = None
            events = [e for key, e in self._entries.items() if key in self._changed]
            self._changed.clear()
            if events:
                self._loop.create_task(self._send({'type': 'activity', 'events': events}, generation, watch))

    def on_stream_delta(self, session_id='', turn_id='', iteration=0, delta='', kind='text', **kwargs: Any) -> None:
        # Private reasoning is not promoted to visible assistant text.
        if kind != 'text' or not isinstance(delta, str):
            return
        with self._lock:
            if (session_id, turn_id) not in self._turns:
                return
            self._touch((session_id, turn_id))
            key = self._id('a', session_id, turn_id, iteration)
            old = self._entries.get(key, {})
            if old.get('done'):
                return
            self._upsert({'id': key, 'at': old.get('at', self._now()), 'kind': 'assistant',
                          'text': self._text(old.get('text', '') + delta), 'done': False})
            self._assistant_by_turn[(session_id, turn_id)] = key

    def on_stream_end(self, session_id='', turn_id='', iteration=0, final_text='', **kwargs: Any) -> None:
        with self._lock:
            if (session_id, turn_id) not in self._turns:
                return
            self._touch((session_id, turn_id))
            key = self._id('a', session_id, turn_id, iteration)
            old = self._entries.get(key, {})
            text = self._text(final_text) or old.get('text', '')
            if text or old:
                self._upsert({'id': key, 'at': old.get('at', self._now()), 'kind': 'assistant', 'text': text, 'done': True})
                self._assistant_by_turn[(session_id, turn_id)] = key

    def post_llm_call(self, session_id='', turn_id='', assistant_response='', **kwargs: Any) -> None:
        """Authoritative final fallback, including non-streaming clients and late stream queues."""
        with self._lock:
            scope = (session_id, turn_id)
            if scope not in self._turns:
                return
            self._touch(scope)
            key = self._assistant_by_turn.get(scope, self._id('a', session_id, turn_id, 'final'))
            old = self._entries.get(key, {})
            text = self._text(assistant_response) or old.get('text', '')
            if old.get('done') and text != old.get('text'):
                key = self._id('a', session_id, turn_id, 'final')
                old = self._entries.get(key, {})
            if text or old:
                self._upsert({'id': key, 'at': old.get('at', self._now()), 'kind': 'assistant', 'text': text, 'done': True})
                self._assistant_by_turn[scope] = key

    def on_interim_message(self, session_id='', turn_id='', text='', already_streamed=False, **kwargs: Any) -> None:
        if already_streamed:
            return
        with self._lock:
            scope = (session_id, turn_id)
            if scope not in self._turns:
                return
            self._touch(scope)
            text = self._text(text)
            old = self._entries.get(self._assistant_by_turn.get(scope, ''), {})
            if not text or old.get('text') == text:
                return
            self._serial += 1
            key = self._id('a', session_id, turn_id, f'interim:{self._serial}')
            self._upsert({'id': key, 'at': self._now(), 'kind': 'assistant', 'text': text, 'done': True})

    @classmethod
    def _input(cls, args) -> str:
        if isinstance(args, dict):
            for key in ('command', 'cmd', 'code', 'path', 'file_path', 'pattern', 'query', 'url', 'prompt'):
                if isinstance(args.get(key), str):
                    return cls._text(args[key], 600)
        try:
            return cls._text(json.dumps(args, ensure_ascii=False), 600)
        except (TypeError, ValueError):
            return ''

    def pre_tool_call(self, session_id='', turn_id='', tool_call_id='', tool_name='', args=None, **kwargs: Any) -> None:
        with self._lock:
            scope = (session_id, turn_id)
            if scope not in self._turns or not tool_call_id:
                return
            self._touch(scope)
            key = self._id('tool', session_id, turn_id, tool_call_id)
            at = self._now()
            intent = ''
            if isinstance(args, dict):
                intent = self._text(args.get('description') or args.get('intent'), 600).strip()
                code = args.get('code')
                if not intent and isinstance(code, str) and code.lstrip().startswith('#'):
                    intent = self._text(code.lstrip().split('\n', 1)[0].lstrip('# '), 600)
            name = self._text(tool_name, 120)
            self._tools[key] = {'scope': scope, 'name': name, 'at': at}
            if intent:
                self._activity[scope] = intent
            entry = {'id': key, 'at': at, 'kind': 'tool', 'name': name, 'input': self._input(args), 'output': '', 'state': 'running'}
            if intent:
                entry['intent'] = intent
            self._upsert(entry)
            self._schedule_status()

    def post_tool_call(self, session_id='', turn_id='', tool_call_id='', tool_name='', result='', status='', **kwargs: Any) -> None:
        with self._lock:
            key = self._id('tool', session_id, turn_id, tool_call_id)
            self._tools.pop(key, None)
            if (session_id, turn_id) in self._turns:
                self._touch((session_id, turn_id))
            entry = self._entries.get(key)
            if entry is None:
                self._schedule_status()
                return
            if not isinstance(result, str):
                try:
                    result = json.dumps(result, ensure_ascii=False)
                except (TypeError, ValueError):
                    result = ''
            output = result if len(result) <= 4000 else '…' + result[-3999:]
            self._upsert({**entry, 'output': output, 'state': 'error' if status in ('error', 'failed', 'blocked', 'denied') else 'done'})
            self._schedule_status()
