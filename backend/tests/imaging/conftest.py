"""Long tests and downloads run only when they are asked for, for example with ``-m slow``."""

from __future__ import annotations

from pathlib import Path

import pytest

HERE = Path(__file__).parent
ON_REQUEST = ("slow", "network")


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    if config.option.markexpr or any("::" in argument for argument in config.args):
        return  # chosen by the person who started the run
    for item in items:
        if HERE in item.path.parents:
            for name in ON_REQUEST:
                if item.get_closest_marker(name):
                    item.add_marker(pytest.mark.skip(reason=f"run with -m {name}"))
