import unittest
from typing import Sequence

from openai_contract import offered_actions


def request_with_actions(
    actions: list[str],
    lease_turns: Sequence[object] | None = None,
) -> dict[str, object]:
    properties: dict[str, object] = {"action": {"type": "string", "enum": actions}}
    required: list[str] = ["action"]
    if lease_turns is not None:
        properties["turns"] = {"type": "integer", "enum": list(lease_turns)}
        required.append("turns")
    return {
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "anonymous_routing_action",
                "strict": True,
                "schema": {
                    "type": "object",
                    "additionalProperties": False,
                    "properties": properties,
                    "required": required,
                },
            },
        }
    }


class OfferedActionsTest(unittest.TestCase):
    def test_accepts_multi_letter_actions(self) -> None:
        actions = ["A", "Z", "AA", "AB", "C:low", "C:high"]

        self.assertEqual(
            offered_actions(request_with_actions(actions), max_actions=700),
            (actions, []),
        )

    def test_accepts_lease_schema(self) -> None:
        actions = ["A", "B"]

        self.assertEqual(
            offered_actions(
                request_with_actions(actions, lease_turns=[5, 10, 30]),
                max_actions=700,
            ),
            (actions, [5, 10, 30]),
        )

    def test_rejects_invalid_lease_turns(self) -> None:
        for lease_turns in ([], [0], [-5], [5, 5], [5, "10"], [True, 10]):
            with self.subTest(lease_turns=lease_turns):
                with self.assertRaisesRegex(ValueError, "invalid lease turns enum"):
                    offered_actions(
                        request_with_actions(["A", "B"], lease_turns=lease_turns),
                        max_actions=700,
                    )

    def test_rejects_lease_schema_without_turns_required(self) -> None:
        request = request_with_actions(["A", "B"], lease_turns=[5, 10])
        schema = request["response_format"]["json_schema"]["schema"]  # type: ignore[index]
        schema["required"] = ["action"]  # type: ignore[index]

        with self.assertRaisesRegex(ValueError, "strict router action JSON schema"):
            offered_actions(request, max_actions=700)

    def test_rejects_invalid_or_duplicate_actions(self) -> None:
        for actions in (["A", "a"], ["A", "A"], ["A", "A1"], ["A", "B:"], ["A", "B:HIGH"]):
            with self.subTest(actions=actions):
                with self.assertRaisesRegex(ValueError, "invalid action enum"):
                    offered_actions(request_with_actions(actions), max_actions=700)

    def test_enforces_action_count_bounds(self) -> None:
        for actions, maximum in ((["A"], 700), (["A", "B", "C"], 2)):
            with self.subTest(actions=actions, maximum=maximum):
                with self.assertRaisesRegex(ValueError, "invalid action enum"):
                    offered_actions(request_with_actions(actions), max_actions=maximum)


if __name__ == "__main__":
    unittest.main()
