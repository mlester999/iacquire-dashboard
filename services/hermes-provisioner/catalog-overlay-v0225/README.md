# Hermes v0.22.5 catalog overlay

This overlay adds the iAcquire complete/challenge catalog contract to the official Hermes
v0.22.5 image. The base is pinned by multi-platform image-index digest
`sha256:9c5561579f3ffdf333401797094ac3a743738d6c25d40f4331c7bf77b694238d` and upstream source
commit `bf0203a794a07aac3ff764972ab9087baa4e4f4e`. `UPSTREAM_SHA256SUMS` verifies every
upstream source file before installation. `SHA256SUMS` pins the reviewed overlay and installer.

Growth Partner chat and source-backed reviews require `no_tools` for each model request.
The header and body marker must agree. Selected sessions, rooms, proxies and response chains
are excluded. A gateway running a session queue advertises support only when the pinned local
authority and all five queue hooks are present. Regular runs retain their profile permissions.

During the image build, `install_queue_scope.py` checks each source anchor and compiles all
five changes before writing them to the image. The restriction is part of one queued request.
The session owner validates it again on recovery and restores it during execution. A restricted
turn always builds a fresh agent with an empty tool list, skips the shared agent and schema
caches, and blocks inline and registry tool execution. It cannot set the next turn's permissions.
Source collection still uses the app's tenant allowlist and budget checks.

The API route uses Hermes' current `model_tools.get_tool_definitions` path and its registered
tool metadata. `update_last_resolved=False` keeps read-only catalog requests from changing the
global last-tool snapshot. Each response echoes a fresh caller challenge and reports an explicit
`complete` state. The upstream v0.22.5 capabilities endpoint advertises route descriptors as
`{"method":"GET","path":"/v1/tools"}`; the portal and worker accept this exact object form
and the existing array form, while rejecting extra fields, wrong methods, or other paths. Unknown
toolsets, unresolved schemas, enabled MCP inventory, or non-default context-engine inventory fail
closed. The client runtime explicitly selects `no_mcp`, and the worker retains its existing exact
toolset, provenance, and 6/6 readiness checks.

This is a narrowly scoped iAcquire compatibility layer; it is not upstream Hermes functionality.
The previous v0.22.3 image locked Node.js v26.7.0, which is in the affected Node.js 26.x range for
the high-severity Brotli decoder issue in the [October 21, 2026 Node.js security release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases/).
The v0.22.5 pin carries Node.js v26.12.1. This candidate must pass a fresh isolated image build and
two-tenant runtime acceptance before production review. That check sends the same question through
both permanent conversations and verifies the streamed and saved answers against the two distinct
synthetic businesses. The local model fixture refuses any tools on those requests. A successful
candidate does not change a running gateway. A separate owner-approved rollout is required.
