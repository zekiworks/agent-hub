"""Hermes plugin: a delivery counts as seen from conversation_history only where it reached the model as a user turn,
not where the assistant's own words merely mention its header (zeki #9291)."""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

PLUGIN = Path(__file__).resolve().parents[1] / "packages/hermes-plugin/message-bus"
spec = importlib.util.spec_from_file_location("hermes_bus_seen_under_test", PLUGIN / "__init__.py", submodule_search_locations=[str(PLUGIN)])
assert spec is not None and spec.loader is not None
bus = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bus
spec.loader.exec_module(bus)


class Context:
    _manager = type("Manager", (), {"has_gateway_message_injector": True})()

    def __init__(self):
        self.injected: list[str] = []

    def inject_message(self, text, **kwargs):
        self.injected.append(text)
        return True


class Socket:
    def __init__(self):
        self.frames: list[dict] = []

    async def send(self, text):
        self.frames.append(json.loads(text))


def delivery(seq: int) -> dict:
    return {
        "type": "deliver", "wake": True, "replyTo": "@carol",
        "conversation": {"id": "g_1", "kind": "dm", "members": ["carol", "zeki"], "addressed": ["carol", "zeki"]},
        "message": {"seq": seq, "from": "carol", "fromKind": "human", "text": f"question {seq}", "files": [],
                    "createdAt": 0, "receipts": [{"to": "zeki"}], "wake": ["zeki"]},
    }


class SeenTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="hermes-seen-test-")
        self.patches = [patch.object(bus, "STATE_DIR", Path(self.tmp.name)), patch.dict(os.environ, {"HERMES_HOME": self.tmp.name})]
        for p in self.patches:
            p.start()
        self.ctx = Context()
        client = bus.BusClient("http://unused.invalid", "zeki")
        client.my_id = lambda: "zeki"
        self.bridge = bus.GatewayBridge(self.ctx, client, "session-key")
        self.ws = Socket()
        self.bridge.loop = asyncio.get_running_loop()
        self.bridge.ws = self.ws

    async def asyncTearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def frames(self, kind: str) -> list[int]:
        return [f["seq"] for f in self.ws.frames if f["type"] == kind]

    async def test_a_header_only_in_the_assistant_s_own_words_is_not_seen(self):
        await self.bridge._deliver(self.ws, delivery(1))
        history = [{"role": "assistant", "content": "I expect [message-bus] #1 @carol soon"}]
        self.bridge.pre_llm_call(session_id="other", user_message="continue", conversation_history=history)
        await asyncio.sleep(0.05)
        self.assertEqual(self.frames("seen"), [])


if __name__ == "__main__":
    unittest.main()
