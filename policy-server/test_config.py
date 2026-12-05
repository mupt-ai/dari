import json
from pathlib import Path
import tempfile
import unittest

from config import load_config

HERE = Path(__file__).parent


class LoadConfigTest(unittest.TestCase):
    def test_every_shipped_config_loads(self) -> None:
        for path in HERE.glob("*.json"):
            with self.subTest(path.name):
                config = load_config(path)
                self.assertEqual(len(config["artifact"]["expected_merged_sha256"]), 64)
                self.assertTrue(config["hugging_face"]["revision"])

    def test_release_config(self) -> None:
        config = load_config(HERE / "dari-router-1.1.json")
        self.assertEqual(config["service"]["served_model"], "dari-router-1.1")
        self.assertEqual(config["service"]["lease_turns"], list(range(5, 201)))
        self.assertEqual(
            config["service"]["image_input"],
            {"max_images": 8, "max_image_edge": 1024},
        )
        self.assertEqual(config["runtime"]["vllm"], "0.26.0")

    def load_with(self, **service: object) -> dict:
        raw = json.loads((HERE / "dari-router-1.1.json").read_text())
        raw["service"].update(service)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            path.write_text(json.dumps(raw))
            return load_config(path)

    def test_rejects_a_reasoning_effort_qwen_does_not_have(self) -> None:
        with self.assertRaisesRegex(ValueError, "reasoningStrength"):
            self.load_with(reasoningStrength="high")

    def test_lease_turns_need_the_lease_protocol(self) -> None:
        with self.assertRaisesRegex(ValueError, "leaseProtocol"):
            self.load_with(leaseProtocol=False)


if __name__ == "__main__":
    unittest.main()
