"""Tests for tools/vk-bench.py's arithmetic and its order of work: the
frame rate and the bytes read back a frame that two samples of the
Vulkan renderer's counters give, the order sites and games are measured
in, and the table printed at the end. Nothing here starts a browser or
reaches the network."""

import importlib.util
import os
import sys
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "..", "..", "tools", "vk-bench.py")

# The renderer's counters at the start and the end of a window, as
# GZDoom gave them on the driver that read its buffers back: 150
# presents in 15 s, 10 MB read back at each.
WINDOW_SECONDS = 15
STARTED = {"presents": 500, "bytesRead": 5_000_000_000, "errors": 0}
ENDED = {"presents": 650, "bytesRead": 6_500_000_000, "errors": 0}
PRESENTS_A_SECOND = 10.0
BYTES_A_PRESENT = 10_000_000

# Two sites and two games, to check the order of takes with.
SITES = ["old", "new"]
GAMES = ["gzdoom", "taisei"]
ROUNDS = 2


def unreached(*args, **kwargs):
    raise AssertionError("the test opened a socket")


def load():
    """vk-bench.py as a module. It imports gui-test.py and cpu-test.py,
    which import websocket; the test environment does not have it and
    nothing here connects, so a placeholder module stands in."""
    placeholder = types.ModuleType("websocket")
    placeholder.create_connection = unreached
    sys.modules.setdefault("websocket", placeholder)
    spec = importlib.util.spec_from_file_location("vk_bench", TOOL)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class RatesTest(unittest.TestCase):
    """What two samples of the renderer's counters say about the window
    between them."""

    def test_window_rates(self):
        """Gives rates() the counters before and after a 15 s window.
        Checks the presents a second and the bytes read back a present
        are those of the window alone, not of the run since boot."""
        bench = load()
        rates = bench.rates(STARTED, ENDED, WINDOW_SECONDS)
        self.assertEqual(rates.presents_a_second, PRESENTS_A_SECOND)
        self.assertEqual(rates.bytes_a_present, BYTES_A_PRESENT)
        self.assertEqual(rates.errors, 0)

    def test_no_presents(self):
        """Gives rates() a window in which the renderer presented
        nothing, as a program that stopped drawing leaves it. Checks
        the answer is zero frames and zero bytes a frame, not a
        division by zero."""
        bench = load()
        rates = bench.rates(STARTED, STARTED, WINDOW_SECONDS)
        self.assertEqual(rates.presents_a_second, 0)
        self.assertEqual(rates.bytes_a_present, 0)

    def test_errors_are_the_run_s(self):
        """Gives rates() counters whose error count stood at 3 by the
        window's end. Checks every error of the run is reported, since
        one before the window can explain a rate inside it."""
        bench = load()
        rates = bench.rates(STARTED, {**ENDED, "errors": 3}, WINDOW_SECONDS)
        self.assertEqual(rates.errors, 3)


class OrderTest(unittest.TestCase):
    """The order takes are made in."""

    def test_sites_alternate(self):
        """Asks for the takes of two sites, two games and two rounds.
        Checks the sites take turns inside each game of each round, so
        a machine that slows down over the run slows both sites alike."""
        bench = load()
        self.assertEqual(
            list(bench.takes_in_turn(SITES, GAMES, ROUNDS)),
            [
                (0, "gzdoom", "old"),
                (0, "gzdoom", "new"),
                (0, "taisei", "old"),
                (0, "taisei", "new"),
                (1, "gzdoom", "old"),
                (1, "gzdoom", "new"),
                (1, "taisei", "old"),
                (1, "taisei", "new"),
            ],
        )


class TableTest(unittest.TestCase):
    """The table printed after the last take."""

    def test_one_row_a_game_and_site(self):
        """Gives table() three rounds of one game on two sites. Checks
        each site has one row with its rounds in order, the rate to one
        decimal and the read back in megabytes, or 0 when nothing was
        read."""
        bench = load()
        results = {
            ("gzdoom", "old"): [
                bench.Rates(8.7, 10_200_000, 0),
                bench.Rates(9.8, 10_200_000, 0),
                bench.Rates(10.1, 10_200_000, 0),
            ],
            ("gzdoom", "new"): [
                bench.Rates(20.5, 0, 0),
                bench.Rates(20.7, 0, 0),
                bench.Rates(21.1, 0, 0),
            ],
        }
        lines = bench.table(results)
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0].split(), ["gzdoom", "old", "8.7,", "9.8,", "10.1", "10.2", "MB", "0"])
        self.assertEqual(lines[1].split(), ["gzdoom", "new", "20.5,", "20.7,", "21.1", "0", "0"])


if __name__ == "__main__":
    unittest.main()
