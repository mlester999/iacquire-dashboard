"""Apply the tool-scope hooks only to the exact v0.22.5 sources in the image build.

Keep Hermes in charge of ownership, dispatch, replay, recovery and profile routing.
A restriction belongs to one admission. Session defaults must never carry it over.
"""
from __future__ import annotations

import sys
from pathlib import Path

from verify_overlay import _verify_manifest

HOOK = "IACQUIRE_QUEUE_SCOPE_V1 = True"
PATCHES = {
    "gateway/platforms/api_server_runs.py": (
        ("    idempotency_scope, idempotency_key, _openai_error,\n",
         "    idempotency_scope, idempotency_key, _openai_error, *, iacquire_tool_scope,\n"),
        ("                run_owner_scope=self._run_owners[run_id],",
         "                run_owner_scope=self._run_owners[run_id], iacquire_tool_scope=iacquire_tool_scope,"),
        ("            idempotency_scope, idempotency_key, _openai_error)",
         "            idempotency_scope, idempotency_key, _openai_error,\n"
         "            iacquire_tool_scope=_api_server.current_run_tool_scope())"),
    ),
    "gateway/session_api_turn.py": (
        ("    policy = current['settings'].get('room_execution_policy') if current else None",
         "    from gateway.platforms.api_server_run_tool_scope import current_run_tool_scope\n"
         "    if current and current.get('iacquire_tool_scope') != current_run_tool_scope():\n"
         "        raise RuntimeStoreError('invalid_params')\n"
         "    policy = current['settings'].get('room_execution_policy') if current else None"),
        ("    return {'adapter': adapter, 'settings': settings, 'history': data['history'] if data else None,",
         "    return {'adapter': adapter, 'settings': settings, 'history': data['history'] if data else None,\n"
         "            'iacquire_tool_scope': data.get('iacquire_tool_scope') if data else None,"),
        ("                         'relay_metadata', 'resume_unanswered'}",
         "                         'relay_metadata', 'resume_unanswered', 'iacquire_tool_scope'}\n"
         "                or ('iacquire_tool_scope' in data and (data['iacquire_tool_scope'] != 'no_tools'\n"
         "                    or not data.get('run_owner_scope') or live.source.platform != Platform.API_SERVER))"),
        ("    run_owner_scope = kwargs.get('run_owner_scope')",
         "    if kwargs.get('iacquire_tool_scope') is not None:\n"
         "        if kwargs['iacquire_tool_scope'] != 'no_tools' or not kwargs.get('active_run_id'):\n"
         "            raise RuntimeStoreError('invalid_params')\n"
         "        payload['api_turn_v1']['iacquire_tool_scope'] = 'no_tools'\n"
         "    run_owner_scope = kwargs.get('run_owner_scope')"),
    ),
    "gateway/session_ingress.py": (
        ("            response = await authority.runner._handle_message(event)",
         "            from gateway.platforms.api_server_run_tool_scope import scope_for_admission, scoped_run_tool_scope\n"
         "            with scoped_run_tool_scope(scope_for_admission(row['payload'], is_api)):\n"
         "                response = await authority.runner._handle_message(event)"),
    ),
    "gateway/run_turn.py": (
        ("        if self._get_proxy_url():\n            result = await self._run_agent_via_proxy(",
         "        if self._get_proxy_url():\n"
         "            from gateway.platforms.api_server_run_tool_scope import current_run_tool_scope\n"
         "            if current_run_tool_scope() is not None:\n"
         "                raise RuntimeError('Tool-free turns require a local executor')\n"
         "            result = await self._run_agent_via_proxy("),
    ),
    "gateway/session_execution.py": (
        ("        sig = runner._agent_config_signature(",
         "        from gateway.platforms.api_server_run_tool_scope import current_run_tool_scope, guard_tool_free_agent\n"
         "        if current_run_tool_scope() == 'no_tools':\n"
         "            # The default agent cache treats None and [] as the same signature.\n"
         "            # A scoped agent cannot be fetched from or published to that cache.\n"
         "            ctx.enabled_toolsets = []\n"
         "            agent = self._build_fresh_agent(\n"
         "                turn_route, platform_key, combined_ephemeral, max_iterations, reasoning_config, pr, skip_context_files,\n"
         "            )\n"
         "            # Reuse Hermes' one-turn soft release, including when the catalog guard fails.\n"
         "            state = runner._peek_session_state(ctx.session_key)\n"
         "            if (state is None or state.turn.agent is None or ctx.run_generation is None\n"
         "                    or not runner._is_session_run_current(ctx.session_key, ctx.run_generation)):\n"
         "                self._release_evicted_agent(agent)\n"
         "                raise RuntimeError('Tool-free turn lost its execution slot')\n"
         "            state.turn.retired_agents.append(agent)\n"
         "            guard_tool_free_agent(agent)\n"
         "            return agent, False\n"
         "        sig = runner._agent_config_signature("),
    ),
}


def adapt(path: str, source: str) -> str:
    if HOOK in source:
        raise ValueError(f"Scope hook already installed in {path}")
    for before, after in PATCHES[path]:
        if source.count(before) != 1:
            raise ValueError(f"Unexpected Hermes source layout in {path}")
        source = source.replace(before, after)
    source = source.rstrip() + "\n\n" + HOOK + "\n"
    compile(source, path, "exec")
    return source


def install(root: Path) -> None:
    overlay = Path(__file__).resolve().parent
    _verify_manifest(root, overlay / "UPSTREAM_SHA256SUMS")
    _verify_manifest(overlay, overlay / "SHA256SUMS")
    files = {root / path: adapt(path, (root / path).read_text(encoding="utf-8")) for path in PATCHES}
    for path, result in files.items():
        path.write_bytes(result.encode("utf-8"))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Expected the isolated Hermes image source root")
    install(Path(sys.argv[1]).resolve(strict=True))
