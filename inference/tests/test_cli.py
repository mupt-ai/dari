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


if __name__ == "__main__":
    unittest.main()
