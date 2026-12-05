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


def load_config(path: Path) -> dict[str, Any]:
    raw = json.loads(path.read_text())
    if raw.get("schemaVersion") != 1:
        raise ValueError(f"{path}: schemaVersion must be 1")
    config = snake_keys(raw)
    service = config["service"]
    # Qwen3.8's chat template has no "high" effort.
    if service.get("reasoning_strength") not in (None, "low", "medium", "xhigh"):
        raise ValueError(f"{path}: service.reasoningStrength must be low, medium, or xhigh")
    lease = service.pop("lease_turns", None)
    if lease is not None:
        if not service.get("lease_protocol"):
            raise ValueError(f"{path}: service.leaseTurns requires service.leaseProtocol")
        if not 1 <= lease["min"] <= lease["max"]:
            raise ValueError(f"{path}: service.leaseTurns needs 1 <= min <= max")
        service["lease_turns"] = list(range(lease["min"], lease["max"] + 1))
    return config
