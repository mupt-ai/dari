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
                artifact = config["artifact"]
                self.assertEqual(len(artifact["expected_adapter_sha256"]), 64)
                if artifact.get("adapter_mode") == "unmerged_lora":
                    self.assertEqual(len(artifact["expected_converted_sha256"]), 64)
                    self.assertTrue(artifact["lora_adapter_name"])
                else:
                    self.assertEqual(len(artifact["expected_merged_sha256"]), 64)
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

    def test_inkling_release_config(self) -> None:
        config = load_config(HERE / "dari-router-1.2.json")
        self.assertEqual(config["service"]["served_model"], "dari-router-1.2")
        self.assertEqual(config["artifact"]["adapter_mode"], "unmerged_lora")
        self.assertEqual(config["service"]["lease_turns"], [5, 10, 30])
        self.assertIsNone(config["service"].get("image_input"))
        self.assertEqual(config["runtime"]["vllm"], "0.36.0")
        self.assertEqual(config["runtime"]["transformers"], "5.27.1")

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

    def test_inkling_accepts_explicit_lease_turns_list_and_high_effort(self) -> None:
        raw = json.loads((HERE / "dari-router-1.1.json").read_text())
        raw["artifact"]["baseModel"] = "thinkingmachines/Inkling-2-Mini"
        raw["service"]["reasoningStrength"] = "high"
        raw["service"]["leaseTurns"] = [5, 10, 30]
        raw["service"].pop("imageInput", None)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "inkling.json"
            path.write_text(json.dumps(raw))
            config = load_config(path)
        self.assertEqual(config["service"]["reasoning_strength"], "high")
        self.assertEqual(config["service"]["lease_turns"], [5, 10, 30])


if __name__ == "__main__":
    unittest.main()
