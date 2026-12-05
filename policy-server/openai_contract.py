"""Validation for the OpenAI-compatible router request contract."""

import re
from typing import Any

# A letter, optionally followed by the thinking level for cache-sharing levels.
ACTION_PATTERN = re.compile(r"[A-Z]+(?::[a-z]+)?")


def offered_actions(
    body: dict[str, Any], *, max_actions: int
) -> tuple[list[str], list[int]]:
    """Validated (actions, lease_turns) from the strict router schema.

    Two shapes are supported: the per-turn schema requiring exactly
    ``{"action"}`` and the lease schema requiring exactly
    ``{"action", "turns"}`` with an integer turns enum. ``lease_turns`` is
    empty for per-turn requests.
    """
    response_format = body.get("response_format")
    try:
        json_schema = response_format["json_schema"]
        schema = json_schema["schema"]
        properties = schema["properties"]
        action_schema = properties["action"]
        actions = action_schema["enum"]
    except (KeyError, TypeError):
        raise ValueError(
            "response_format must be json_schema with properties.action.enum"
        ) from None
    leased = isinstance(properties, dict) and "turns" in properties
    expected_properties = {"action", "turns"} if leased else {"action"}
    expected_required = ["action", "turns"] if leased else ["action"]
    if (
        set(response_format) != {"type", "json_schema"}
        or response_format.get("type") != "json_schema"
        or set(json_schema) != {"name", "strict", "schema"}
        or not isinstance(json_schema.get("name"), str)
        or not json_schema["name"]
        or json_schema.get("strict") is not True
        or set(schema)
        != {
            "type",
            "properties",
            "required",
            "additionalProperties",
        }
        or schema.get("type") != "object"
        or schema.get("required") != expected_required
        or schema.get("additionalProperties") is not False
        or set(properties) != expected_properties
        or set(action_schema) != {"type", "enum"}
        or action_schema.get("type") != "string"
    ):
        raise ValueError("only the strict router action JSON schema is supported")
    if (
        not isinstance(actions, list)
        or not 2 <= len(actions) <= max_actions
        or len(set(actions)) != len(actions)
        or any(
            not isinstance(action, str)
            or not ACTION_PATTERN.fullmatch(action)
            for action in actions
        )
    ):
        raise ValueError("invalid action enum")
    lease_turns: list[int] = []
    if leased:
        turns_schema = properties["turns"]
        offered_turns = turns_schema.get("enum") if isinstance(turns_schema, dict) else None
        if (
            not isinstance(turns_schema, dict)
            or set(turns_schema) != {"type", "enum"}
            or turns_schema.get("type") != "integer"
            or not isinstance(offered_turns, list)
            or len(offered_turns) == 0
            or len(set(offered_turns)) != len(offered_turns)
            or any(
                not isinstance(turns, int) or isinstance(turns, bool) or turns <= 0
                for turns in offered_turns
            )
        ):
            raise ValueError("invalid lease turns enum")
        lease_turns = offered_turns
    return actions, lease_turns
