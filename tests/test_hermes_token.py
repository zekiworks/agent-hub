"""Hermes reads its token file override like hubEnv in TypeScript: AGENT_HUB_TOKEN_FILE when set (an empty one means
the default, as the client's `||` does), else the older AGENT_BUS_TOKEN_FILE (agent-bus → agent-hub, 1.0.1)."""
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

PLUGIN = Path(__file__).resolve().parents[1] / "packages/hermes-plugin/message-bus"
spec = importlib.util.spec_from_file_location("hermes_bus_token_under_test", PLUGIN / "__init__.py", submodule_search_locations=[str(PLUGIN)])
assert spec is not None and spec.loader is not None
bus = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bus
spec.loader.exec_module(bus)


class TokenFileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.hub, self.bus, self.state = root / "hub-token", root / "bus-token", root / "state"
        self.hub.write_text("hub\n")
        self.bus.write_text("bus\n")
        self.state.mkdir()
        (self.state / "agent-token").write_text("default\n")
        self.state_dir = patch.object(bus, "STATE_DIR", self.state)
        self.state_dir.start()

    def tearDown(self):
        self.state_dir.stop()
        self.tmp.cleanup()

    def token(self, env):
        clean = {k: v for k, v in os.environ.items() if k not in ("AGENT_HUB_TOKEN_FILE", "AGENT_BUS_TOKEN_FILE")}
        with patch.dict(os.environ, {**clean, **env}, clear=True):
            return bus.agent_token()

    def test_new_name_wins(self):
        self.assertEqual(self.token({"AGENT_HUB_TOKEN_FILE": str(self.hub), "AGENT_BUS_TOKEN_FILE": str(self.bus)}), "hub")

    def test_old_name_alone_still_works(self):
        self.assertEqual(self.token({"AGENT_BUS_TOKEN_FILE": str(self.bus)}), "bus")

    def test_empty_new_name_means_the_default_not_the_old_name(self):
        self.assertEqual(self.token({"AGENT_HUB_TOKEN_FILE": "", "AGENT_BUS_TOKEN_FILE": str(self.bus)}), "default")

    def test_neither_means_the_default(self):
        self.assertEqual(self.token({}), "default")


class HubHomeTests(unittest.TestCase):
    """hub_home: ~/.agent-bus wherever it exists, else ~/.agent-hub (hubHome in packages/protocol/src/home.ts)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.env = patch.dict(os.environ, {"HOME": self.tmp.name})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def test_new_machine_gets_agent_hub(self):
        self.assertEqual(bus.hub_home(), self.home / ".agent-hub")

    def test_agent_bus_wherever_it_exists(self):
        (self.home / ".agent-bus").mkdir()
        self.assertEqual(bus.hub_home(), self.home / ".agent-bus")
        (self.home / ".agent-hub").mkdir()
        self.assertEqual(bus.hub_home(), self.home / ".agent-bus")


if __name__ == "__main__":
    unittest.main()
