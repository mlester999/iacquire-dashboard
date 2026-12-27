"""Unit tests for the per-run no-tools boundary; no Hermes service or network is used."""

from __future__ import annotations

import ast
import asyncio
import importlib.util
import json
import sys
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).parent
OVERLAY = ROOT / "catalog-overlay-v0225"
MODULE_PATH = OVERLAY / "gateway" / "platforms" / "api_server_run_tool_scope.py"
SPEC = importlib.util.spec_from_file_location("api_server_run_tool_scope_test", MODULE_PATH)
assert SPEC and SPEC.loader
scope = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(scope)


class RunToolScopeTests(unittest.TestCase):
    def test_scope_requires_matching_header_and_idempotency_body_marker(self):
        self.assertIsNone(scope.parse_run_tool_scope(None, None))
        self.assertEqual(scope.parse_run_tool_scope("no_tools", "no_tools"), "no_tools")
        for header, body in ((None, "no_tools"), ("no_tools", None), ("web", "web"), ("no_tools", "web")):
            with self.subTest(header=header, body=body), self.assertRaises(ValueError):
                scope.parse_run_tool_scope(header, body)

    def test_no_tools_scope_removes_every_toolset_and_normal_scope_is_unchanged(self):
        self.assertEqual(scope.toolsets_for_scope(["memory", "web"], "no_tools"), [])
        self.assertEqual(scope.toolsets_for_scope(["memory", "web"], None), ["memory", "web"])
        self.assertEqual(scope.toolsets_for_scope(None, None), None)

    def test_only_the_patched_local_authority_can_claim_support(self):
        self.assertTrue(scope.no_tool_scope_supported(None))
        self.assertFalse(scope.no_tool_scope_supported(object()))
        modules = {name: ModuleType(name) for name in (
            "gateway", "gateway.session_authority", "gateway.platforms", "gateway.platforms.api_server_runs",
            "gateway.run_turn", "gateway.session_api_turn", "gateway.session_ingress", "gateway.session_execution",
        )}
        class Authority:
            runner = SimpleNamespace(_get_proxy_url=lambda: None)
        modules["gateway.session_authority"].SessionAuthority = Authority
        for key, module in modules.items():
            module.IACQUIRE_QUEUE_SCOPE_V1 = True
            if "." in key:
                parent, attribute = key.rsplit(".", 1)
                setattr(modules[parent], attribute, module)
        with patch.dict(sys.modules, modules):
            self.assertTrue(scope.no_tool_scope_supported(Authority()))
            modules["gateway.session_ingress"].IACQUIRE_QUEUE_SCOPE_V1 = False
            self.assertFalse(scope.no_tool_scope_supported(Authority()))
            modules["gateway.session_ingress"].IACQUIRE_QUEUE_SCOPE_V1 = True
            Authority.runner._get_proxy_url = lambda: "remote"
            self.assertFalse(scope.no_tool_scope_supported(Authority()))

    def test_recovered_admissions_are_isolated_from_prior_and_parallel_runs(self):
        scoped = {"api_turn_v1": {"run_owner_scope": "owner", "iacquire_tool_scope": "no_tools"}}
        unscoped = {"api_turn_v1": {"settings": {}}}

        async def execute(payload):
            restored = json.loads(json.dumps(payload))
            with scope.scoped_run_tool_scope(scope.scope_for_admission(restored, True)):
                await asyncio.sleep(0)
                return await asyncio.to_thread(scope.toolsets_for_current_run, ["memory"])

        async def check():
            with scope.scoped_run_tool_scope("no_tools"):
                self.assertEqual(await asyncio.gather(execute(unscoped), execute(scoped)), [["memory"], []])
            self.assertEqual(await execute(scoped), [])
            self.assertEqual(await execute(unscoped), ["memory"])
            self.assertIsNone(scope.current_run_tool_scope())
        asyncio.run(check())
        for value in (False, None, "web", {}, ["no_tools"]):
            with self.assertRaises(ValueError):
                scope.scope_for_admission({"api_turn_v1": {"run_owner_scope": "owner", "iacquire_tool_scope": value}}, True)
        with self.assertRaises(ValueError):
            scope.scope_for_admission(scoped, False)
        with self.assertRaises(ValueError):
            scope.scope_for_admission({"api_turn_v1": {"iacquire_tool_scope": "no_tools"}}, True)

    def test_fresh_scoped_agent_rejects_inline_dispatch_and_nonempty_catalogs(self):
        clean = SimpleNamespace(tools=[], valid_tool_names=set())
        with scope.scoped_run_tool_scope("no_tools"):
            scope.guard_tool_free_agent(clean)
            with self.assertRaises(RuntimeError):
                clean._execute_tool_calls("memory", [])
            for tools, names in ((["memory"], set()), ([], {"web"})):
                with self.assertRaises(RuntimeError):
                    scope.guard_tool_free_agent(SimpleNamespace(tools=tools, valid_tool_names=names))

    def test_scoped_agent_retires_with_its_own_turn_and_leaves_the_cache_alone(self):
        # Exercise the installer hook against a minimal resolver with the pinned cache anchor.
        source = """class Resolver:
    def resolve(self, runner, ctx):
        turn_route = platform_key = combined_ephemeral = max_iterations = reasoning_config = pr = skip_context_files = None
        sig = runner._agent_config_signature()
        return runner.cache[sig], True
"""
        modules = {"gateway.platforms.api_server_run_tool_scope": scope}
        with patch.dict(sys.modules, modules), patch.object(sys, "path", [str(OVERLAY), *sys.path]):
            from install_queue_scope import adapt
            namespace = {}
            exec(adapt("gateway/session_execution.py", source), namespace)
            resolver = namespace["Resolver"]()
            turn = SimpleNamespace(agent=object(), retired_agents=[])
            ctx = SimpleNamespace(session_key="api", run_generation=1, enabled_toolsets=["memory"])
            cached = object()
            runner = SimpleNamespace(
                cache={"api": cached}, _agent_config_signature=lambda: "api",
                _peek_session_state=lambda key: SimpleNamespace(turn=turn) if key == "api" else None,
                _is_session_run_current=lambda key, generation: key == "api" and generation == 1,
            )
            released = []
            resolver._release_evicted_agent = released.append
            self.assertEqual(resolver.resolve(runner, ctx), (cached, True))
            self.assertEqual(ctx.enabled_toolsets, ["memory"])
            with scope.scoped_run_tool_scope("no_tools"):
                clean = SimpleNamespace(tools=[], valid_tool_names=set())
                resolver._build_fresh_agent = lambda *args: clean
                self.assertEqual(resolver.resolve(runner, ctx), (clean, False))
                self.assertEqual(ctx.enabled_toolsets, [])
                self.assertEqual(turn.retired_agents, [clean])
                self.assertEqual(released, [])
                turn.retired_agents.clear()

                invalid = SimpleNamespace(tools=["memory"], valid_tool_names={"memory"})
                resolver._build_fresh_agent = lambda *args: invalid
                with self.assertRaisesRegex(RuntimeError, "Cannot verify"):
                    resolver.resolve(runner, ctx)
                self.assertEqual(turn.retired_agents, [invalid])
                turn.retired_agents.clear()

                ctx.run_generation = 2
                stale = SimpleNamespace(tools=[], valid_tool_names=set())
                resolver._build_fresh_agent = lambda *args: stale
                with self.assertRaisesRegex(RuntimeError, "lost its execution slot"):
                    resolver.resolve(runner, ctx)
                self.assertEqual(released, [stale])
                self.assertEqual(turn.retired_agents, [])
            self.assertEqual(resolver.resolve(runner, ctx), (cached, True))

    def test_scope_flows_into_the_long_lived_run_task_and_resets_afterward(self):
        async def read_scope():
            return scope.current_run_tool_scope()

        async def check():
            self.assertIsNone(scope.current_run_tool_scope())
            with scope.scoped_run_tool_scope("no_tools"):
                self.assertEqual(await asyncio.create_task(read_scope()), "no_tools")
            self.assertIsNone(scope.current_run_tool_scope())

        asyncio.run(check())

    def test_gateway_and_dispatch_overlay_wire_the_scope_before_tools_can_run(self):
        api_server = (OVERLAY / "gateway" / "platforms" / "api_server.py").read_text(encoding="utf-8")
        model_tools = (OVERLAY / "model_tools.py").read_text(encoding="utf-8")
        ast.parse(api_server)
        ast.parse(model_tools)
        self.assertIn("parse_run_tool_scope(", api_server)
        self.assertIn('"run_tool_scope_no_tools"', api_server)
        self.assertIn('"X-Hermes-Session-Key" in request.headers', api_server)
        self.assertIn("guard_tool_free_agent(agent)", api_server)
        self.assertIn("toolsets_for_current_run(enabled_toolsets)", api_server)
        definitions = model_tools.split("def get_tool_definitions(", 1)[1]
        self.assertLess(definitions.index("current_run_tool_scope()"), definitions.index("_tool_defs_cache.get"))
        self.assertIn("Tool execution is disabled for this run.", model_tools)


if __name__ == "__main__":
    unittest.main()
