"""Read a policy config (see dari-router-1.1.json) into the dict the server uses.

Keys become snake_case, and ``leaseTurns`` {min, max} becomes the list of
lease lengths. A missing key raises KeyError where it is first used.
"""

import json
from pathlib import Path
import re
from typing import Any


def snake(name: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def snake_keys(value: Any) -> Any:
    if isinstance(value, dict):
        return {snake(key): snake_keys(item) for key, item in value.items()}
    return value


_QWEN_REASONING_STRENGTHS = (None, "low", "medium", "xhigh")
_INKLING_REASONING_STRENGTHS = (
    None,
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
)


def load_config(path: Path) -> dict[str, Any]:
    raw = json.loads(path.read_text())
    if raw.get("schemaVersion") != 1:
        raise ValueError(f"{path}: schemaVersion must be 1")
    config = snake_keys(raw)
    service = config["service"]
    base_model = str(config.get("artifact", {}).get("base_model", "")).lower()
    allowed_strengths = (
        _INKLING_REASONING_STRENGTHS
        if "inkling" in base_model
        else _QWEN_REASONING_STRENGTHS
    )
    if service.get("reasoning_strength") not in allowed_strengths:
        raise ValueError(
            f"{path}: service.reasoningStrength must be one of "
            f"{[v for v in allowed_strengths if v is not None]}"
        )
    lease = service.pop("lease_turns", None)
    if lease is not None:
        if not service.get("lease_protocol"):
            raise ValueError(f"{path}: service.leaseTurns requires service.leaseProtocol")
        if isinstance(lease, list):
            if (
                not lease
                or any(isinstance(v, bool) or not isinstance(v, int) or v < 1 for v in lease)
                or len(set(lease)) != len(lease)
            ):
                raise ValueError(
                    f"{path}: service.leaseTurns list must contain distinct positive integers"
                )
            service["lease_turns"] = list(lease)
        else:
            if not 1 <= lease["min"] <= lease["max"]:
                raise ValueError(f"{path}: service.leaseTurns needs 1 <= min <= max")
            service["lease_turns"] = list(range(lease["min"], lease["max"] + 1))
    return config
