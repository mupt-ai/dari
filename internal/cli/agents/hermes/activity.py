"""Attach Activity identity only to inference through the configured Dari provider."""
from hermes_cli.config import load_config


# Start/stop hooks bracket a delegated agent, including nested delegates.
children = {}


def started(child_session_id, parent_session_id, child_role, **_):
    if child_session_id and parent_session_id:
        root = children.get(parent_session_id, (parent_session_id,))[0]
        children[child_session_id] = (root, parent_session_id, child_role)


def stopped(child_session_id, **_):
    children.pop(child_session_id, None)


def tag_turn(request, session_id, platform, base_url, **_):
    # Hermes may resolve a named custom provider as 'custom'. Match the
    # configured endpoint, never send session identity to a different service.
    provider = load_config().get("providers", {}).get("dari", {})
    if not base_url or base_url.rstrip("/") != provider.get("base_url", "").rstrip("/"):
        return
    if not session_id:
        return
    headers = dict(request.get("extra_headers") or {})
    kind = {"subagent": "subagent", "cron": "workflow"}.get(platform, "main")
    headers.update({"x-session-affinity": session_id, "x-dari-hermes-kind": kind})
    branch = children.get(session_id)
    if branch:
        root, parent, role = branch
        headers.update({"x-dari-hermes-kind": "subagent", "x-dari-hermes-root": root,
                        "x-dari-hermes-parent": parent, "x-dari-hermes-role": role})
    return {"request": {**request, "extra_headers": headers}}


def register(ctx):
    ctx.register_hook("subagent_start", started)
    ctx.register_hook("subagent_stop", stopped)
    ctx.register_middleware("llm_request", tag_turn)
