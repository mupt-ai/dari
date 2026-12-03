"""The model commands that must work before any weights are downloaded."""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class ListModels(unittest.TestCase):
    def test_lists_supported_models_that_are_not_installed(self):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as empty:
            env = {**os.environ, "PYTHONPATH": str(root), "HF_HUB_CACHE": empty}
            out = subprocess.run(
                [sys.executable, "-m", "dari_engine.cli", "list"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            # Listing downloads nothing.
            self.assertEqual(os.listdir(empty), [])
        self.assertEqual(
            out.splitlines(),
            ["NAME            STATUS", "inkling-2-mini  not installed"],
        )


class MachineSettings(unittest.TestCase):
    def test_memory_picks_the_largest_row_it_reaches(self):
        from dari_engine.catalog import MODELS

        model = MODELS["inkling-2-mini"]
        gb = 1024**3
        self.assertIsNone(model.setting(16 * gb))
        tight = model.setting(24 * gb)
        self.assertEqual(tight["context_window"], 16384)
        self.assertIn("warning", tight)
        self.assertNotIn("warning", model.setting(32 * gb))
        self.assertEqual(model.setting(32 * gb)["context_window"], 32768)
        self.assertEqual(model.setting(48 * gb)["context_window"], 65536)
        self.assertEqual(model.setting(128 * gb)["context_window"], 131072)


class PullProgressFile(unittest.TestCase):
    def test_reports_the_most_advanced_byte_bar_and_skips_count_bars(self):
        from dari_engine.engines.inkling.backend import PullProgress

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "progress"
            os.environ["DARI_PULL_PROGRESS"] = str(path)
            try:
                PullProgress.seen, PullProgress.written = {}, 0.0
                files = PullProgress(total=3, unit="it", disable=True)
                shard = PullProgress(total=100, unit="B", disable=True)
                small = PullProgress(total=10, unit="B", disable=True)
                small.update(10)
                files.update(1)
                PullProgress.written = 0.0
                shard.update(70)
                self.assertEqual(path.read_text(), "70")
                # A progress file that cannot be written never fails the pull.
                os.environ["DARI_PULL_PROGRESS"] = str(Path(tmp) / "missing" / "p")
                PullProgress.written = 0.0
                shard.update(10)
            finally:
                del os.environ["DARI_PULL_PROGRESS"]


if __name__ == "__main__":
    unittest.main()
