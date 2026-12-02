#!/usr/bin/env python3
"""Measure how fast games draw through guest Vulkan, on one site or on
several in turn.

gui-test's vulkan case asks whether vkcube draws. It cannot see a
driver that draws every frame right and half as many of them: unkernel
0.2.0-261128's kwvk read GZDoom's light and bone buffers back into the
guest after every frame, 10 MB a present, and GZDoom drew at 9 frames a
second where the driver before drew 20 (pithings/unkernel#82). Nothing
failed. This boots each game with guest Vulkan on, starts the game at
the page's shell, lets it settle, and reads the Vulkan renderer's own
counters over a window: frames presented a second, and bytes read back
into the guest a frame.

    nix run .#vk-bench -- --site <old site> --site <new site>
    nix run .#vk-bench -- --site <site> --only gzdoom --rounds 1

Run it at every unkernel update, with the site before the update first
and the site after it second. Several sites take turns inside each
round, so a machine that slows down over the run slows them alike. A
site is named in the table by the unkernel version it carries
(vendor/unkernel/VERSION).

The games:

    gzdoom  GZDoom on its Vulkan renderer, Freedoom's E1M1. It declares
            storage buffers it only reads without `readonly`, which is
            what the driver read back.
    taisei  Taisei's SDL 3 GPU renderer on Vulkan, its menu.
    ddnet   The DDNet client with `gfx_backend Vulkan`, its menu.

The browser is headless Chromium with the host's GPU for both WebGL and
WebGPU, since the numbers are a GPU's: on SwiftShader (--webgpu
software) the adapter draws on the CPU and the rate measures that. A
take whose page got no WebGPU adapter fails. The machine's load average
is printed before and after each take: a busy machine has given GZDoom
5 frames a second where a rerun gave 19, and Taisei 7 where the takes
around it gave 58, with the load at 3 before the take and 28 after.

A boot needs the network: the closures come from cache.nixos.org.
"""

import argparse
import collections
import importlib.util
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))


def load(name, filename):
    """Import a sibling tool by file name; they have hyphens."""
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, filename))
    assert spec is not None and spec.loader is not None, filename
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gui = load("guitest", "gui-test.py")
cpu = gui.cpu

# A game: the packages its link names and the line typed at the page's
# shell, which leaves the game running.
Game = collections.namedtuple("Game", "packages command")

# Freedoom's first episode, which GZDoom is told to load: nixpkgs'
# freedoom puts its WADs under share/games/doom, and the guest's shell
# expands the store path.
FREEDOOM_WAD = "/nix/store/*-freedoom-*/share/games/doom/freedoom1.wad"

# The games, by the name --only takes. Taisei is pinned to the version
# the page's Try link boots (docs/gui.md, "Vulkan programs").
GAMES = {
    "gzdoom": Game(
        ["gzdoom", "freedoom"],
        f"gzdoom -iwad {FREEDOOM_WAD} +vid_fullscreen 0 +vid_preferbackend 1 +map E1M1 &\n",
    ),
    "taisei": Game(["taisei@1.4.6"], "TAISEI_RENDERER=sdlgpu:vulkan taisei &\n"),
    "ddnet": Game(["ddnet"], 'DDNet "gfx_backend Vulkan" &\n'),
}

# How long a game runs after its first frame before the window opens,
# and how long the window is: the frame rate is that of the last 15 s
# of 70, by which time GZDoom has loaded its map and compiled its
# pipelines.
SETTLE_SECONDS = 55
WINDOW_SECONDS = 15

# How many times each game is measured on each site.
DEFAULT_ROUNDS = 3

# When the closure downloads: before the shell starts, so a game's
# start reads no store path over the network.
FETCH = "all"

# The file of a built site that names the unkernel version it carries
# (nix/vendor.nix).
VERSION_FILE = os.path.join("vendor", "unkernel", "VERSION")

# Bytes in the megabyte the table counts read back in.
MEGABYTE = 1_000_000

# What a window of a game's run gave: frames the renderer presented a
# second, bytes it read back into the guest a frame, and the errors the
# renderer had counted by the window's end.
Rates = collections.namedtuple("Rates", "presents_a_second bytes_a_present errors")


def rates(started, ended, seconds):
    """The Rates of the window between two samples of the renderer's
    counters (vm.vk.stats.renderer), `seconds` apart."""
    presents = ended["presents"] - started["presents"]
    read_back = ended["bytesRead"] - started["bytesRead"]
    bytes_a_present = read_back / presents if presents else 0
    return Rates(presents / seconds, bytes_a_present, ended["errors"])


def takes_in_turn(sites, games, rounds):
    """Every take as (round, game, site), in the order they are made:
    the sites take turns inside each game of each round."""
    for round_number in range(rounds):
        for game in games:
            for site in sites:
                yield round_number, game, site


def table(results):
    """The lines of the closing table: for each game and site, the
    presents a second of every round, then the most bytes read back a
    present of any round, then the most errors. `results` maps
    (game, site) to its rounds' Rates."""
    lines = []
    for (game, site), rounds in results.items():
        presents = ", ".join(f"{r.presents_a_second:.1f}" for r in rounds)
        read_back = max(r.bytes_a_present for r in rounds)
        read = f"{read_back / MEGABYTE:.1f} MB" if read_back else "0"
        errors = max(r.errors for r in rounds)
        lines.append(f"{game:<8} {site:<24} {presents:<22} {read:<10} {errors}")
    return lines


def site_name(directory):
    """The unkernel version the built site in `directory` carries, or
    the directory's own name for a site without one."""
    path = os.path.join(directory, VERSION_FILE)
    if not os.path.exists(path):
        return os.path.basename(os.path.normpath(directory))
    with open(path) as f:
        return f.read().strip()


def renderer_stats(browser):
    """The Vulkan renderer's counters now. Fails the run when the page
    has no renderer on a WebGPU device, since nothing drew through
    Vulkan then."""
    status = gui.vk_value(browser, "status")
    if status is None or status["state"] != gui.VK_READY:
        why = "no navigator.gpu" if status is None else status["error"]
        raise SystemExit(f"FAIL the page has no Vulkan renderer: {why}")
    return gui.vk_value(browser, "stats")["renderer"]


def measure(browser, base, game):
    """Boot `game`'s packages with guest Vulkan on, start the game at
    the page's shell, and return the Rates of its window."""
    seconds = gui.boot(
        browser, base, game.packages, FETCH, gui.VIEWPORT_DESKTOP, vulkan=gui.Vulkan.ON
    )
    print(f"  shell after {seconds:.1f} s")

    # The game, and its window's first frame.
    browser.type(game.command)
    seconds = gui.first_frame(browser)
    print(f"  first frame {seconds:.1f} s after the command")

    # The window: the renderer's counters at its two ends.
    time.sleep(SETTLE_SECONDS)
    started_at = time.monotonic()
    started = renderer_stats(browser)
    time.sleep(WINDOW_SECONDS)
    ended = renderer_stats(browser)
    window = rates(started, ended, time.monotonic() - started_at)

    adapter = gui.vk_value(browser, "status")["adapter"]
    print(
        f"  {window.presents_a_second:.1f} presents a second,"
        f" {window.bytes_a_present / MEGABYTE:.1f} MB read back a present,"
        f" {window.errors} errors, on {adapter}"
    )
    return window


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--site",
        action="append",
        required=True,
        help="a built site directory to serve; several are measured in turn",
    )
    parser.add_argument(
        "--only", action="append", choices=list(GAMES), help="measure this game alone"
    )
    parser.add_argument(
        "--rounds",
        type=int,
        default=DEFAULT_ROUNDS,
        help=f"times each game is measured on each site (default {DEFAULT_ROUNDS})",
    )
    parser.add_argument(
        "--browser", help="Chromium's binary (default: $TRYNIX_BROWSER, or chromium on PATH)"
    )
    parser.add_argument(
        "--webgpu",
        choices=[gui.WEBGPU_HARDWARE, gui.WEBGPU_SOFTWARE],
        default=gui.WEBGPU_HARDWARE,
        help="Chromium's WebGPU: the host's GPU (the default) or SwiftShader's",
    )
    args = parser.parse_args()
    binary = args.browser or os.environ.get("TRYNIX_BROWSER", gui.CHROMIUM)

    # One server a site, each named by the unkernel version it carries.
    servers = {}
    for directory in args.site:
        name = site_name(directory)
        if name in servers:
            parser.error(f"two sites carry {name}")
        servers[name] = cpu.serve(directory)

    results = collections.defaultdict(list)
    workdir = tempfile.mkdtemp()
    try:
        takes = takes_in_turn(list(servers), args.only or list(GAMES), args.rounds)
        for round_number, game, site in takes:
            load_average = os.getloadavg()[0]
            print(f"{game} on {site}, round {round_number + 1}, load average {load_average:.1f}")

            # A browser and a profile of the take's own, so no take
            # starts with another's compiled shaders or cached files.
            base, _ = servers[site]
            profile = os.path.join(workdir, f"{game}-{site}-{round_number}")
            browser = gui.Chromium(
                binary, profile, cpu.Gpu.HARDWARE, gui.WEBGPUS[args.webgpu]
            )
            try:
                results[(game, site)].append(measure(browser, base, GAMES[game]))
            finally:
                browser.close()

            # The load once more: work that started on the machine
            # during the take shows here and not in the line above.
            print(f"  load average {os.getloadavg()[0]:.1f} after")
    finally:
        for _, shutdown in servers.values():
            shutdown()

    print()
    print(f"{'game':<8} {'site':<24} {'presents a second':<22} {'read back':<10} errors")
    for line in table(results):
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
