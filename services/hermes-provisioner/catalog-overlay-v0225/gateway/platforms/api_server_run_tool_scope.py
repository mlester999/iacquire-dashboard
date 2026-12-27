"""Per-request tool scope for iAcquire's authenticated /v1/runs adapter."""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Iterator, Optional

NO_TOOLS_SCOPE = "no_tools"
TOOL_SCOPE_HEADER = "X-IAcquire-Tool-Scope"
TOOL_SCOPE_BODY_KEY = "iacquire_tool_scope"

_RUN_TOOL_SCOPE: ContextVar[Optional[str]] = ContextVar("iacquire_api_run_tool_scope", default=None)


def parse_run_tool_scope(header_value: Any, body_value: Any) -> Optional[str]:
    """Require the header and body marker to agree so idempotency includes the scope."""
    if header_value is None and body_value is None:
        return None
    if header_value == NO_TOOLS_SCOPE and body_value == NO_TOOLS_SCOPE:
        return NO_TOOLS_SCOPE
    raise ValueError("The iAcquire run tool scope must match in the request header and body.")


def no_tool_scope_supported(session_authority: Any) -> bool:
    """Only the direct executor or a complete, local, pinned FIFO may accept this scope."""
    if session_authority is None:
        return True
    try:
        from gateway.session_authority import SessionAuthority
        from gateway import run_turn, session_api_turn, session_execution, session_ingress
        from gateway.platforms import api_server_runs

        hooks = (api_server_runs, session_api_turn, session_ingress, session_execution, run_turn)
        return (type(session_authority) is SessionAuthority
                and all(getattr(module, "IACQUIRE_QUEUE_SCOPE_V1", False) is True for module in hooks)
                and not session_authority.runner._get_proxy_url())
    except Exception:
        # A missing hook or indeterminate routing must never advertise tool-free execution.
        return False


def scope_for_admission(payload: dict, is_api: bool) -> Optional[str]:
    """Reconstruct one admission, including on a resumed FIFO. Do not inherit another task's scope."""
    data = payload.get("api_turn_v1", {})
    if not isinstance(data, dict):
        raise ValueError("Invalid API admission")
    if TOOL_SCOPE_BODY_KEY not in data:
        return None
    if not is_api or not data.get("run_owner_scope") or data[TOOL_SCOPE_BODY_KEY] != NO_TOOLS_SCOPE:
        raise ValueError("Invalid run scope")
    return NO_TOOLS_SCOPE


def guard_tool_free_agent(agent: Any) -> None:
    """Refuse a nonempty model catalog and block inline as well as registry dispatch."""
    if current_run_tool_scope() != NO_TOOLS_SCOPE or agent.tools or agent.valid_tool_names:
        raise RuntimeError("Cannot verify the tool-free agent")

    def reject_tool_calls(*args: Any, **kwargs: Any) -> None:
        raise RuntimeError("Tool execution is disabled for this run.")

    agent._execute_tool_calls = reject_tool_calls


def current_run_tool_scope() -> Optional[str]:
    return _RUN_TOOL_SCOPE.get()


def toolsets_for_scope(enabled_toolsets: Optional[list[str]], scope: Optional[str]) -> Optional[list[str]]:
    """Keep the ordinary profile toolset unchanged; an explicit scope exposes no toolsets."""
    if scope == NO_TOOLS_SCOPE:
        return []
    return enabled_toolsets


def toolsets_for_current_run(enabled_toolsets: Optional[list[str]]) -> Optional[list[str]]:
    return toolsets_for_scope(enabled_toolsets, current_run_tool_scope())


@contextmanager
def scoped_run_tool_scope(scope: Optional[str]) -> Iterator[None]:
    if scope not in (NO_TOOLS_SCOPE, None):
        raise ValueError("Invalid run scope")
    token = _RUN_TOOL_SCOPE.set(scope)
    try:
        yield
    finally:
        _RUN_TOOL_SCOPE.reset(token)
