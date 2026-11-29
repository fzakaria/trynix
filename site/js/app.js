// Page wiring: choose packages out of the nixpkgs-multiverse index —
// by search, by version range, or by raw store path — walk the union of
// their runtime closures live from cache.nixos.org, then boot.
// One of two engines runs the guest in the tab (engine.js): unkernel,
// a Linux kernel compiled to wasm that runs aarch64 programs, or
// qemu-wasm, which emulates an x86_64 machine. Either way the closure
// rides in over 9p and the guest's console lands in the terminal.
// docs/design.md holds the architecture.

import {
  AnalyticsEvent,
  BootMode,
  LoadOperation,
  LoadStage,
  ResolutionOutcome,
  SelectionMethod,
  createLoadTelemetry,
  track,
} from "./analytics.js";
import { reachable, walkClosure } from "./closure.js";
import { fetchNar } from "./store.js";
import { fetchFile, fileInfo, nameOf } from "./files.js";
import { lazyStore, PathOrigin, Priority, References } from "./lazy.js";
import {
  fetchListing,
  forgetListing,
  listingFetcher,
  programsOfListing,
} from "./listing.js";
import { startVM } from "./boot.js";
import { startUnkernel } from "./unkernel.js";
import { fullScreenButton } from "./frame.js";
import { resizeGrip } from "./grip.js";
import { wireHints } from "./hints.js";
import {
  activityStrip,
  commandJob,
  commandProgram,
  enteredLine,
  opensWindows,
  typedLines,
} from "./activity.js";
import {
  DEFAULT_ENGINE,
  Engine,
  foreignSystem,
  engineFor,
  hasJspi,
} from "./engine.js";
import { fetchWithProgress, mapConcurrent, warmHttpCache } from "./net.js";
import { ProgressPanel } from "./progress.js";
import { PackagePicker } from "./search.js";
import { parseSpecs, resolveSpecs } from "./ranges.js";
import {
  bootable,
  identify,
  multiverseUrl,
  searchAttrs,
  versionRowsOf,
} from "./multiverse.js";
import { registerTools } from "./webmcp.js";
import { RangeComplete } from "./complete.js";
import { readUrl, whileRestoring, writeUrl } from "./url.js";
import { isolationOf, LinkBoot, linkBootOf } from "./isolation.js";
import {
  holdsPath,
  NOT_FOUND,
  parseSubstituters,
  readSubstituters,
  setExtraSubstituters,
  siteManifest,
  verify,
} from "./substituters.js";
import { humanBytes } from "./format.js";
import {
  DIGEST_LENGTH,
  DIGEST_PATTERN,
  ENGINE,
  FETCH_CONCURRENCY,
  ENGINE_NAMED,
  GUEST_FILES,
  MACHINE_URL,
  NAR_CONCURRENCY,
  QEMU_MAIN,
  QEMU_WASM,
  QEMU_WORKER,
  SNAPSHOT_URL,
  SYSTEM,
  UNKERNEL_GL,
  UNKERNEL_MAIN,
  UNKERNEL_VK,
  X11_SERVER,
} from "./config.js";
import { asset, assets, manifest } from "./assets.js";
import { buildReport } from "./report.js";
import { binOutputOf } from "./outputs.js";
import { log, onLog } from "./log.js";
import { pause } from "./console.js";
import {
  fallbacksBelow,
  MEMORY_SIZES_MIB,
  memoryLabel,
  pickMemory,
  thisDevice,
} from "./memory.js";
import {
  MAX_CPUS,
  offeredCpus,
  kernelPath,
  pickCpus,
  thisDevice as cpuDevice,
} from "./cpus.js";
import {
  chooseDriver,
  driverNote,
  drawsWithGl,
  publishedDrivers,
} from "./gldriver.js";
import { Downloads, pickDownloads } from "./downloads.js";
import {
  DEFAULT_RELAY,
  Network,
  netSpec,
  pickNetwork,
  relayOf,
} from "./network.js";
import { Sound } from "./sound.js";
import {
  adapterNote,
  canChooseOn,
  pickVulkan,
  probeAdapter,
  Vulkan,
} from "./vulkan.js";
import { BootState, bootButtonOf } from "./boot-button.js";

const STORE_PREFIX = "/nix/store/";

const storePathInput = document.getElementById("store-path");
const walkForm = document.getElementById("walk-form");
const rangesForm = document.getElementById("ranges-form");
const rangesInput = document.getElementById("ranges-input");
const rangesResults = document.getElementById("ranges-results");
const selectionElement = document.getElementById("selection");
const status = document.getElementById("status");
const result = document.getElementById("result");
const bootButton = document.getElementById("boot-button");
const bootSection = document.getElementById("boot");
const bootProgress = document.getElementById("boot-progress");
const terminalElement = document.getElementById("terminal");
const keyBarElement = document.getElementById("keybar");
const consoleElement = document.getElementById("console");
const desktopElement = document.getElementById("desktop");
const soundControl = document.getElementById("sound-control");
const windowsButton = document.getElementById("console-windows");
const fullScreenElement = document.getElementById("console-fullscreen");
const consoleVeil = document.getElementById("console-veil");
const consoleNote = document.getElementById("console-note");
const consoleSpinner = document.getElementById("console-spinner");
const rebootLink = document.getElementById("reboot-link");
const debugLog = document.getElementById("debug-log");
const guestChoice = document.getElementById("guest");
const guestStatus = document.getElementById("guest-status");
const memorySizes = document.getElementById("memory-sizes");
const memoryStatus = document.getElementById("memory-status");
const cpuCounts = document.getElementById("cpu-counts");
const cpuStatus = document.getElementById("cpu-status");
const downloadsChoice = document.getElementById("downloads");
const downloadsStatus = document.getElementById("downloads-status");
const networkChoice = document.getElementById("network");
const networkRelay = document.getElementById("network-relay");
const networkStatus = document.getElementById("network-status");
const vulkanChoice = document.getElementById("vulkan");
const vulkanStatus = document.getElementById("vulkan-status");
const consoleTty = document.getElementById("console-tty");

// What the console veil says once a boot has failed, in place of the
// progress it was reporting.
const BOOT_FAILED_NOTE = "boot failed";

// How the boot tool answers a call made while a boot is under way. The
// call starts nothing and waits for nothing.
const BOOT_UNDER_WAY =
  "a boot is already running; page-state says booted: true once its guest is up";

// The selection: digest -> { digest, label, attr, version, storePath }.
// A package chosen any of the three ways lands here in the same shape,
// which is what lets the URL describe all of them.
//
// Two fields are filled in afterwards, from the network:
//
//   held   whether a configured cache actually holds the path: true,
//          false, or null while nothing has answered yet
//   named  the (attribute, version) a pasted store path turned out to
//          be, when the index can name it
//
// `held` is the page checking rather than claiming, and the store-path
// lane is why it exists: a pasted digest is whatever the reader typed,
// and no index can say whether a cache serves it. For a version that
// came out of the index the answer is nearly always yes, and it still
// costs nothing, since the boot needs that narinfo anyway.
const selection = new Map();

const basenameOf = (info) => info.storePath.slice(STORE_PREFIX.length);

// Accept a full /nix/store path, a store basename, or a bare digest; a
// walk needs only the digest. Returns null when no digest is there.
function digestFromPath(raw) {
  let s = raw.trim();
  if (s.startsWith(STORE_PREFIX)) {
    s = s.slice(STORE_PREFIX.length);
  }
  s = s.slice(0, DIGEST_LENGTH);
  return DIGEST_PATTERN.test(s) ? s : null;
}

// Clicking a version already in the selection takes it back out. The
// picker offers this on the pill itself, so a misclick is undone where
// it happened rather than down at the chips.
function toggle(entry) {
  if (selection.has(entry.digest)) {
    deselect(entry.digest);
    return;
  }
  select(entry);
}

function select(entry) {
  selection.set(entry.digest, entry);
  // A change to the selection ends a failed link's hold on the address.
  unrestored = null;
  render();
  probe(entry);
  if (entry.attr === undefined) {
    name(entry);
  }
}

// Ask the caches whether they hold this path, and redraw when they
// answer. This is the one failure the page can see coming, so it is
// worth saying while there is still a caches box to paste into, rather
// than three seconds into a walk.
async function probe(entry) {
  const held = await holdsPath(entry.digest, readSubstituters());
  entry.held = held;
  // A selection removed while the fetch was in flight stays removed.
  if (selection.has(entry.digest)) {
    render();
  }
}

// Every path that no cache admitted to having, asked again. Adding a
// cache is exactly the fix for a path cache.nixos.org does not serve,
// so the warning on the chip is re-earned rather than left standing.
function reprobe() {
  for (const entry of selection.values()) {
    if (entry.held !== true) {
      probe(entry);
    }
  }
}

// What a pasted store path is, when the index can say. The multiverse
// publishes a digest-keyed lookup, so 32 opaque characters become an
// attribute, a version, and a link to the page describing them.
async function name(entry) {
  // A path nobody can name is still a path this page can boot, so a
  // lookup that failed goes to the log and leaves the chip as pasted.
  let named;
  try {
    named = await identify(entry.digest);
  } catch (err) {
    log(`naming ${entry.label}: ${err.message}`);
    return;
  }
  if (named === null) {
    return;
  }
  entry.named = named;
  if (selection.has(entry.digest)) {
    render();
  }
}

function deselect(digest) {
  selection.delete(digest);
  notes = [];
  // A change to the selection ends a failed link's hold on the address.
  unrestored = null;
  render();
}

// The extra caches in effect: the page's copy of what the caches box
// under Settings says, and what the link carries.
let extraCaches = [];

// The files the link names by URL and hash (files.js, url.js `file`),
// which the next boot puts in the guest's store. They stay in the link
// as the selection changes, and a chip's x takes one out.
let linkedFiles = readUrl().files;

// Why a file the link names could not be fetched, by URL, for its chip
// and the status line. A file fetched since is taken out.
const fileFailures = new Map();

// The package picker, once the lanes below have built it. Named here
// because render() marks its pills, and a selection can change before
// the lanes are wired (a shared link restores one).
let picker;

// The link for what is on screen: the selection and the caches.
function urlState() {
  const entries = [...selection.values()];
  return {
    pkgs: entries
      .filter((e) => e.attr !== undefined)
      .map((e) => ({ attr: e.attr, version: e.version })),
    paths: entries
      .filter((e) => e.attr === undefined)
      .map((e) => e.storePath ?? e.digest),
    caches: extraCaches,
    files: linkedFiles,
  };
}

// The engine a link for `state` has to name, or null when the link
// can leave the engine out.
//
// A store path runs on one engine only, the one whose system the path
// was built for, so a link carrying a store path always says which. A
// link of package names resolves against whichever engine opens the
// link, and names the engine only when the reader's own link did and
// the engine is not the default. An engine the page fell back to for
// this browser stays out, because the next reader's browser may be
// able to run the default.
function linkEngine(state) {
  if (state.paths.length > 0) {
    return ENGINE;
  }
  return ENGINE_NAMED && ENGINE !== DEFAULT_ENGINE ? ENGINE : null;
}

// The memory size the page's link names (url.js, `mem`), or null. A
// size chosen in Settings goes into the link too, so the address bar
// always says what the next boot asks for.
let linkedMemory = readUrl().memory;

// The unkernel guest's memory for the next boot (memory.js): the link's
// size, else the device's default.
const device = thisDevice();
let memory = pickMemory({ linked: linkedMemory, device });

// The CPU count the page's link names (url.js, `cpus`), or null, and
// the count for the next boot (cpus.js), chosen the way memory is.
let linkedCpus = readUrl().cpus;
const cpuHost = cpuDevice(device);
let cpus = pickCpus({ linked: linkedCpus, device: cpuHost });

// When the next boot downloads its closure (downloads.js, url.js
// `fetch`): the link's choice, else on first use. A choice made in
// Settings goes into the link, as the memory does.
let linkedDownloads = readUrl().downloads;
let downloads = pickDownloads({ linked: linkedDownloads, engine: ENGINE });

// The command the page's link types at the shell once the guest is up
// (url.js, `run`), or null. The link keeps it, so a copied link shows
// the next reader the same thing; without boot=1 that link still waits
// for the Boot button.
const linkedRun = readUrl().run;

// Whether the next boot has a network, and through which Wisp relay
// (network.js, url.js `net` and `wisp`): the link's choice and relay,
// else on through unkernel's relay. A choice made in Settings goes into
// the link, as the memory does.
let linkedNetwork = readUrl().network;
let linkedRelay = readUrl().relay;
let network = pickNetwork({
  linked: linkedNetwork,
  linkedRelay,
  engine: ENGINE,
});

// The guest's sound switch (sound.js, url.js `sound`): on unless the
// link turns it off. The console bar's switch puts its position in the
// link.
let linkedSound = readUrl().sound;

// Guest Vulkan's switch for the next boot (vulkan.js, url.js `vk`): the
// link's position, else on where the browser's WebGPU has a GPU. A
// choice made in Settings goes into the link, as the memory does.
let linkedVulkan = readUrl().vulkan;

// This browser's WebGPU adapter, asked once however many ask: the
// default position when the link has none (vulkanSettled), and the
// Settings lane's status line (probeVulkan).
let adapterAnswer = null;

function askAdapter() {
  adapterAnswer ??= probeAdapter(navigator.gpu);
  return adapterAnswer;
}

// The position until the adapter has answered: the link's, else off.
let vulkan = pickVulkan({ linked: linkedVulkan, adapter: null });

// The link the page was opened with, while restore() is still looking
// the link's packages up in the index, or null. Until the restore is
// done every link the page writes keeps the opening link's packages
// and paths (url.js, whileRestoring).
let opening = null;

// The link the page was opened with, after a restore that failed, or
// null. The address keeps the link's packages and paths, so a reload
// tries the link again, until the selection changes.
let unrestored = null;

// Whether the boot a link asked for (boot=1) is still to start. The
// address keeps boot=1 until a boot starts, so a reload before then
// boots: the reader's reload, or on a first visit the COOP/COEP shim's.
let linkedBoot = false;

// What the status line says while a link's boot waits for the shim's
// reload (restored, below).
const WAITING_FOR_ISOLATION =
  "the boot waits for the page to reload with cross-origin isolation";

// This load's cross-origin isolation (isolation.js). Read once, before
// the shim's worker can take control of the page, which would not
// isolate this load.
const ISOLATION = isolationOf({
  crossOriginIsolated: globalThis.crossOriginIsolated,
  isSecureContext: globalThis.isSecureContext,
  serviceWorker: globalThis.navigator?.serviceWorker,
});

// The link for what is on screen, as a URL relative to this page.
// `engine` names an engine for the link in place of the one
// linkEngine picks, which is how the guest choice under Settings moves
// the page to the other engine with every other setting kept.
function link({ boot = false, engine = null } = {}) {
  const state = whileRestoring(urlState(), opening ?? unrestored);
  return writeUrl(state, {
    boot: boot || linkedBoot,
    engine: engine ?? linkEngine(state),
    memory: linkedMemory,
    cpus: linkedCpus,
    downloads: linkedDownloads,
    network: linkedNetwork,
    relay: linkedRelay,
    sound: linkedSound,
    vulkan: linkedVulkan,
    run: linkedRun,
  });
}

// What the page has to say about the selection beyond the chips: a
// version a link asked for that the index does not have, or has and
// cannot boot. Kept here rather than written straight to the status
// line because every redraw rewrites that line, and a note about a
// package is still true after the next chip lands. Cleared by the next
// thing the reader does.
let notes = [];

function setNotes(list) {
  notes = list;
  render();
}

// One chip, carrying the same two targets a version pill in the picker
// carries: the label links to what the index says about this package,
// and the x removes it from the selection. A pasted store path the
// index cannot name has nothing to link to, so its label is plain text.
function chipFor(entry) {
  const target =
    entry.attr !== undefined
      ? { attr: entry.attr, version: entry.version }
      : (entry.named ?? null);

  const chip = document.createElement("span");
  chip.className = entry.held === false ? "chip missing" : "chip";

  // A pasted store path the index could name says what it is. The path
  // itself stays in the tooltip either way.
  const text =
    entry.named === undefined
      ? entry.label
      : `${entry.named.attr} ${entry.named.version}`;
  const held = entry.held === false ? `: ${NOT_FOUND}` : "";

  const label = document.createElement(target === null ? "span" : "a");
  label.textContent = `${text}${entry.held === false ? " ⚠" : ""}`;
  label.title = `${entry.storePath ?? entry.digest}${held}`;
  if (target !== null) {
    label.className = "out";
    label.href = multiverseUrl(target);
    label.title =
      `${target.attr} ${target.version ?? ""} on nixmultiverse.com`.trim() +
      `. ${entry.storePath ?? entry.digest}${held}`;
    label.rel = "noopener";
    label.target = "_blank";
  }

  const drop = document.createElement("button");
  drop.type = "button";
  drop.className = "drop";
  drop.textContent = "✕";
  drop.title = `remove ${text}`;
  drop.ariaLabel = `remove ${text} from the selection`;
  drop.onclick = () => deselect(entry.digest);

  chip.append(label, drop);
  return chip;
}

// One chip for a file the link names: its name, with the URL, the hash
// and any failure in the tooltip, and an x that takes it out of the
// link. A file that could not be fetched is marked as a path no cache
// holds is.
function fileChipFor(file) {
  const failure = fileFailures.get(file.url);
  const name = nameOf(file.url);

  const chip = document.createElement("span");
  chip.className = failure === undefined ? "chip" : "chip missing";

  const label = document.createElement("span");
  label.textContent = `${name}${failure === undefined ? "" : " ⚠"}`;
  label.title = [
    `${file.url}, pinned to ${file.hash}; the guest has it in /nix/store`,
    failure,
  ]
    .filter(Boolean)
    .join(". ");

  const drop = document.createElement("button");
  drop.type = "button";
  drop.className = "drop";
  drop.textContent = "✕";
  drop.title = `remove ${name}`;
  drop.ariaLabel = `remove ${name} from the link`;
  drop.onclick = () => {
    linkedFiles = linkedFiles.filter((other) => other !== file);
    fileFailures.delete(file.url);
    render();
  };

  chip.append(label, drop);
  return chip;
}

// Selected paths that a configured cache answered for and none holds.
// A path whose probe is still in flight, or whose caches could not be
// reached, is not among them: neither proves the boot fails.
function unheld() {
  return [...selection.values()].filter((e) => e.held === false);
}

// Why a selection with unheld paths cannot boot, for the status line
// and for an agent's boot call.
function missingNote(missing) {
  return `${NOT_FOUND}: ${missing.map((e) => e.label).join(", ")}`;
}

// The button follows the page's boot (boot-button.js), and offers a
// boot or an addition only when there is something to boot and no cache
// has said it lacks any of it. Adding a cache reprobes, and removing the
// chip redraws, so either fix turns the button back on. The link to
// start over in a fresh VM shows beside a running guest.
function refreshBootButton() {
  const button = bootButtonOf({
    state: bootState,
    selected: selection.size,
    unheld: unheld().length,
  });
  bootButton.textContent = button.label;
  bootButton.disabled = button.disabled;
  rebootLink.hidden = bootState !== BootState.RUNNING;
}

// The chips, the status line, and the address bar all describe the same
// selection, so they are redrawn together.
function render() {
  const entries = [...selection.values()];

  selectionElement.replaceChildren(
    ...entries.map(chipFor),
    ...linkedFiles.map(fileChipFor),
  );
  // The pills in the search list say which versions are chosen, and a
  // version can leave the selection by its chip as well as by its pill.
  picker?.refresh();

  refreshBootButton();

  // A path no cache holds is the one thing worth repeating on every
  // redraw, next to the button it disables.
  const missing = unheld();
  const lines = [...notes];
  if (entries.length === 0) {
    lines.push("nothing selected yet");
  }
  if (missing.length > 0) {
    lines.push(missingNote(missing));
  }
  lines.push(...fileFailures.values());
  status.textContent = lines.join(" · ");

  // A package with an attribute is shareable by name; a raw store path
  // rides as a path, and the caches ride along. Either way the link
  // reproduces this screen.
  history.replaceState(null, "", link());
}

// The guest choice under Settings: the architecture this page boots
// and the engine that runs it, which are one choice because each engine
// runs one architecture (engine.js).
//
// Choosing reloads the page at a link that names the choice, because
// the engine is fixed for the life of the page (config.js, ENGINE).
// The link keeps every setting the page's own link carries (memory,
// CPUs, downloads, network, relay, sound, guest Vulkan, the command to
// run), so each
// engine applies the ones it supports and a switch there and back loses
// none. Package names resolve again on the other side; a store path
// does not travel, and the boot says so if one is carried across
// (checkSystem).
function wireGuestChoice() {
  const option = (engine) =>
    guestChoice.querySelector(`input[value="${engine}"]`);
  option(ENGINE).checked = true;

  // unkernel cannot run without JSPI, so a browser that lacks it is
  // not offered the choice, and is told why.
  if (!hasJspi()) {
    option(Engine.UNKERNEL).disabled = true;
    guestStatus.hidden = false;
    guestStatus.textContent =
      "This browser cannot suspend WebAssembly (JSPI), which unkernel needs, so only the x86_64 guest runs here. Chrome 137, Firefox 153 and Safari 27 have it.";
  }

  guestChoice.addEventListener("change", (event) => {
    location.href = link({ engine: event.target.value });
  });
}
wireGuestChoice();

// Say under Settings when the guest runs on fewer CPUs than it asked
// for: the browser could not start the CPU threads. Only the unkernel
// guest reports a count.
function reportCpus(vm) {
  const ran = vm.cpus;
  if (ran === undefined || ran === cpus.count) {
    return;
  }
  log(`unkernel: asked for ${cpus.count} CPUs, runs on ${ran}`);
  cpuStatus.textContent = `This guest runs on ${ran} CPU${ran === 1 ? "" : "s"}: the browser could not start ${cpus.count}.`;
}

// The memory choice under Settings: one radio per size memory.js offers,
// the size the next boot will ask for checked. A choice goes into the
// link.
function wireMemoryChoice() {
  for (const mib of MEMORY_SIZES_MIB) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "memory";
    input.value = String(mib);
    input.checked = mib === memory.mib;
    label.append(input, memoryLabel(mib));
    memorySizes.append(label);
  }

  memorySizes.addEventListener("change", (event) => {
    const mib = Number(event.target.value);
    memory = { mib, why: "chosen in Settings" };
    linkedMemory = mib;
    history.replaceState(null, "", link());
    memoryStatus.textContent =
      bootState === BootState.RUNNING
        ? `${memoryLabel(mib)} from the next boot; this guest keeps what it booted with`
        : "";
  });
}
wireMemoryChoice();

// The CPU choice under Settings, wired as the memory choice is, with
// the counts this host has the threads for. A page without shared
// memory boots one CPU whatever is chosen, and says so. A link can ask
// for a count Settings does not show, such as 3, or for more than the
// host has threads; the lane says what the guest gets then.
function wireCpuChoice() {
  for (const count of offeredCpus(cpuHost)) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "cpus";
    input.value = String(count);
    input.checked = count === cpus.count;
    input.disabled = !cpuHost.shared && count > 1;
    label.append(input, String(count));
    cpuCounts.append(label);
  }
  if (!cpuHost.shared) {
    cpuStatus.textContent =
      "This page is not cross-origin isolated, so the guest runs on one CPU.";
  } else if (
    linkedCpus !== null &&
    linkedCpus <= MAX_CPUS &&
    cpus.count < linkedCpus
  ) {
    cpuStatus.textContent = `The link asks for ${linkedCpus} CPUs; this browser has ${cpuHost.threads} threads, so the guest gets ${cpus.count}.`;
  }

  cpuCounts.addEventListener("change", (event) => {
    const count = Number(event.target.value);
    cpus = { count, why: "chosen in Settings" };
    linkedCpus = count;
    history.replaceState(null, "", link());
    cpuStatus.textContent =
      bootState === BootState.RUNNING
        ? `${count} from the next boot; this guest keeps what it booted with`
        : "";
  });
}
wireCpuChoice();

// The downloads choice under Settings: on first use, or everything
// before the shell starts. A choice goes into the link and takes effect
// at the next boot.
function wireDownloadsChoice() {
  const option = (mode) =>
    downloadsChoice.querySelector(`input[value="${mode}"]`);
  option(downloads.mode).checked = true;

  downloadsChoice.addEventListener("change", (event) => {
    const mode = event.target.value;
    downloads = { mode, why: "chosen in Settings" };
    linkedDownloads = mode;
    history.replaceState(null, "", link());
    downloadsStatus.textContent =
      bootState === BootState.RUNNING
        ? "from the next boot; this guest keeps the way it started"
        : "";
  });
}
wireDownloadsChoice();

// The settings only the aarch64 guest has (its memory, CPUs, downloads,
// network and Vulkan) are not shown on the x86_64 guest, which has a
// fixed machine, downloads everything first, and has no network device
// and no kwvk.
const UNKERNEL_ONLY_SETTINGS = [
  memorySizes.closest("fieldset"),
  cpuCounts.closest("fieldset"),
  downloadsChoice,
  networkChoice,
  vulkanChoice,
];
if (ENGINE !== Engine.UNKERNEL) {
  for (const setting of UNKERNEL_ONLY_SETTINGS) {
    setting.hidden = true;
  }
}

// The network choice under Settings: on or off, and the relay, empty
// for unkernel's. Both go into the link and take effect at the next
// boot. A relay that is not a ws: or wss: URL is refused, and says so.
// A relay the link names says so, since that relay sees the guest's
// traffic.
function wireNetworkChoice() {
  const option = (mode) =>
    networkChoice.querySelector(`input[name="network"][value="${mode}"]`);
  option(network.mode).checked = true;
  networkRelay.value = linkedRelay ?? "";

  // What the status line says about the relay the link names, if any.
  const relayNote = () =>
    linkedRelay === null
      ? ""
      : `This link sends the guest's network through ${new URL(linkedRelay).host}, not unkernel's relay.`;
  networkStatus.textContent = relayNote();

  // What the status line says once something changed.
  const fromNextBoot = () =>
    [
      relayNote(),
      bootState === BootState.RUNNING
        ? "From the next boot; this guest keeps the network it booted with."
        : "",
    ]
      .filter(Boolean)
      .join(" ");

  networkChoice.addEventListener("change", (event) => {
    // On or off.
    if (event.target.name === "network") {
      const mode = event.target.value;
      network = { ...network, mode, why: "chosen in Settings" };
      linkedNetwork = mode;
      history.replaceState(null, "", link());
      networkStatus.textContent = fromNextBoot();
      return;
    }
    if (event.target !== networkRelay) {
      return;
    }

    // The relay: empty goes back to unkernel's.
    const text = networkRelay.value.trim();
    if (text === "") {
      linkedRelay = null;
      network = { ...network, relay: DEFAULT_RELAY };
      history.replaceState(null, "", link());
      networkStatus.textContent = fromNextBoot();
      return;
    }
    const relay = relayOf(text);
    if (relay === null) {
      networkStatus.textContent = `Not used: a relay is a ws:// or wss:// URL, and "${text}" is not one.`;
      return;
    }
    linkedRelay = relay;
    network = { ...network, relay };
    history.replaceState(null, "", link());
    networkStatus.textContent = fromNextBoot();
  });
}
wireNetworkChoice();

// What the Vulkan status line says (showVulkanStatus): the adapter
// probe's note once it is in, and whether a choice waits for the next
// boot.
let adapterSaid = null;
let vulkanChanged = false;

// The note on the adapter as the status line shows it: its text in its
// tone, and its link, if any, by the link's label. The link opens a new
// tab so that following it leaves a running guest running.
function adapterLine({ text, tone, link }) {
  const note = document.createElement("span");
  note.dataset.tone = tone;
  note.textContent = text;
  if (link === null) {
    return [note];
  }

  const anchor = document.createElement("a");
  anchor.href = link.href;
  anchor.target = "_blank";
  anchor.rel = "noopener";
  anchor.textContent = link.label;
  return [note, " ", anchor];
}

function showVulkanStatus() {
  const parts = adapterSaid === null ? [] : adapterLine(adapterSaid);

  // A choice made while a guest runs waits for the next boot.
  if (vulkanChanged && bootState === BootState.RUNNING) {
    const nextBoot =
      "From the next boot; this guest keeps what it booted with.";
    parts.push(parts.length === 0 ? nextBoot : ` ${nextBoot}`);
  }
  vulkanStatus.replaceChildren(...parts);
}

// The Vulkan choice under Settings: off or on. A choice goes into the
// link and takes effect at the next boot.
function wireVulkanChoice() {
  vulkanChoice.querySelector(`input[value="${vulkan.mode}"]`).checked = true;

  vulkanChoice.addEventListener("change", (event) => {
    const mode = event.target.value;
    vulkan = { mode, why: "chosen in Settings" };
    linkedVulkan = mode;
    vulkanChanged = true;
    history.replaceState(null, "", link());
    showVulkanStatus();
  });
}
wireVulkanChoice();

// The default position, settled: with no position in the link, the
// adapter is asked as the page loads, and its answer sets the switch
// and the Settings box, unless the reader chose a position meanwhile.
// A boot waits for this promise before it reads the switch
// (unkernelEngine). The wait costs a boot no time: the adapter answers
// while the kernel downloads. A link with a position, and the engine
// without guest Vulkan, ask nothing here.
const vulkanSettled =
  linkedVulkan !== null || ENGINE !== Engine.UNKERNEL
    ? Promise.resolve()
    : askAdapter().then((adapter) => {
        if (linkedVulkan !== null) {
          return;
        }
        vulkan = pickVulkan({ linked: null, adapter });
        vulkanChoice.querySelector(`input[value="${vulkan.mode}"]`).checked =
          true;
      });

// Say what this browser's WebGPU adapter is, the first time the
// Settings lane opens on the guest that has Vulkan, and offer On only
// when there is one. The SDK asks for an adapter of its own on the
// guest's first VkInstance.
let adapterAsked = false;

function probeVulkan() {
  if (adapterAsked || ENGINE !== Engine.UNKERNEL) {
    return;
  }
  adapterAsked = true;
  askAdapter().then((adapter) => {
    adapterSaid = adapterNote(adapter);
    vulkanChoice.querySelector(`input[value="${Vulkan.ON}"]`).disabled =
      !canChooseOn(adapter.kind);
    showVulkanStatus();
  });
}

// The console bar's full-screen button, for the terminal and any GUI
// windows over it, whichever engine boots.
fullScreenButton({ consoleElement, button: fullScreenElement });

// The intro's two phrases with a note under each.
wireHints();

// The grip along the console's bottom edge, which resizes the terminal.
resizeGrip({
  grip: document.getElementById("console-grip"),
  terminal: terminalElement,
});

// The debug pane mirrors the log as it is written.
onLog((lines) => {
  debugLog.textContent = lines.join("\n");
  debugLog.scrollTop = debugLog.scrollHeight;
});

const entryOf = (version, selectionMethod = SelectionMethod.PICKER) => ({
  selectionMethod,
  digest: version.digest,
  label: `${version.attr} ${version.version}`,
  attr: version.attr,
  version: version.version,
  storePath: version.storePath,
});

// ---------- the three lanes ----------

picker = new PackagePicker({
  input: document.getElementById("search"),
  results: document.getElementById("search-results"),
  selected: (version) => selection.has(version.digest),
  onToggle: (version) => {
    notes = [];
    toggle(entryOf(version));
  },
});

rangesForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  rangesResults.replaceChildren();
  notes = [];

  // Measure the time spent parsing and resolving package ranges.
  const started = performance.now();
  let specs;
  try {
    specs = parseSpecs(rangesInput.value);
  } catch (err) {
    track(AnalyticsEvent.RANGE, {
      outcome: ResolutionOutcome.FAILED,
      duration_ms: Math.round(performance.now() - started),
    });
    rangesResults.textContent = String(err);
    return;
  }

  let resolution;
  try {
    resolution = await resolveSpecs(specs);
  } catch (err) {
    track(AnalyticsEvent.RANGE, {
      outcome: ResolutionOutcome.FAILED,
      duration_ms: Math.round(performance.now() - started),
    });
    rangesResults.textContent = String(err);
    return;
  }
  const { resolved, problems } = resolution;
  track(AnalyticsEvent.RANGE, {
    outcome:
      problems.length === 0
        ? ResolutionOutcome.SUCCESS
        : resolved.length === 0
          ? ResolutionOutcome.FAILED
          : ResolutionOutcome.PARTIAL,
    duration_ms: Math.round(performance.now() - started),
    package_count: resolved.length,
  });
  for (const version of resolved) {
    select(entryOf(version, SelectionMethod.RANGE));
  }

  const lines = [
    ...resolved.map((v) => `${v.attr} ${v.version}`),
    ...problems.map((p) => `unresolved: ${p}`),
  ];
  rangesResults.textContent = lines.join(" · ");
});

// Autocomplete for the range box, and a live grail link for the line.
// grail answers a question this lane does not ask: whether one moment
// in nixpkgs history satisfied every spec at once, so the versions were
// built against each other.
const grailLink = document.getElementById("grail-link");
grailLink.addEventListener("click", (event) => {
  if (event.target.closest("a") !== null) {
    track(AnalyticsEvent.GRAIL);
  }
});
const GRAIL_URL = "https://fzakaria.github.io/grail/";

function renderGrailLink() {
  const query = rangesInput.value.trim();
  grailLink.replaceChildren();
  if (query === "") {
    return;
  }
  const link = document.createElement("a");
  link.href = `${GRAIL_URL}?q=${encodeURIComponent(query)}`;
  link.textContent = "Check in grail whether these versions ever coexisted";
  link.rel = "noopener";
  link.target = "_blank";
  grailLink.append(link);
}

new RangeComplete({
  input: rangesInput,
  dropdown: document.getElementById("ranges-complete"),
  onAccept: renderGrailLink,
});
rangesInput.addEventListener("input", renderGrailLink);

walkForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const raw = storePathInput.value.trim();
  const digest = digestFromPath(raw);
  if (digest === null) {
    status.textContent = `need a store path with its ${DIGEST_LENGTH}-character digest`;
    return;
  }
  notes = [];
  select({
    digest,
    label: raw.startsWith(STORE_PREFIX) ? raw.slice(STORE_PREFIX.length) : raw,
    storePath: raw.startsWith(STORE_PREFIX) ? raw : undefined,
  });
  storePathInput.value = "";
});

// The cache list: extra substituters and their keys. Every edit that
// parses goes straight into the link; one that does not is said so and
// leaves the last good list in effect.
const cachesInput = document.getElementById("caches-input");
const cachesStatus = document.getElementById("caches-status");

function applyCaches(list) {
  extraCaches = list;
  setExtraSubstituters(list);
  cachesInput.value = list.map((s) => `${s.url} ${s.key}`).join("\n");
  render();
}

cachesInput.addEventListener("input", () => {
  try {
    extraCaches = parseSubstituters(cachesInput.value);
    setExtraSubstituters(extraCaches);
    cachesStatus.textContent =
      extraCaches.length === 0 ? "" : "in the link above";
    render();
    reprobe();
  } catch (err) {
    cachesStatus.textContent = String(err);
  }
});

// The lane tabs: anchors so each is a real link, one visible at a time.
const laneNav = document.getElementById("lanes");
const SETTINGS_LANE = "settings";

// Show the lane named `name` and mark its tab. Opening Settings asks
// for the WebGPU adapter its Vulkan box reports on.
function showLane(name) {
  for (const link of laneNav.querySelectorAll("a[data-lane]")) {
    link.classList.toggle("active", link.dataset.lane === name);
  }
  for (const lane of document.querySelectorAll(".lane[data-lane]")) {
    lane.hidden = lane.dataset.lane !== name;
  }
  if (name === SETTINGS_LANE) {
    probeVulkan();
  }
}

laneNav.addEventListener("click", (event) => {
  const tab = event.target.closest("a[data-lane]");
  if (tab === null) {
    return;
  }
  event.preventDefault();
  showLane(tab.dataset.lane);
});

// A progress row's label that links to a setting (FIRST_USE_ROW) opens
// the Settings lane at that setting and marks it for a moment, so the
// reader sees which box the row meant.
const FLASH_CLASS = "flash";
bootProgress.addEventListener("click", (event) => {
  const link = event.target.closest('a.label[href^="#"]');
  if (link === null) {
    return;
  }
  event.preventDefault();
  const setting = document.getElementById(link.hash.slice(1));
  if (setting === null) {
    return;
  }
  showLane(SETTINGS_LANE);
  setting.scrollIntoView({ behavior: "smooth", block: "center" });
  setting.classList.remove(FLASH_CLASS);
  // Read layout so the animation restarts on a second click.
  void setting.offsetWidth;
  setting.classList.add(FLASH_CLASS);
});

// ---------- the boot ----------

// What the reader selected, each with the `bin` output of a package
// that keeps its programs in one. Booting jq means booting jq.out *and*
// jq.bin: the two are separate store paths and neither references the
// other. Returns [{ digest, bin }], bin null when there is no such
// sibling, or when the index could not say.
async function rootsOf(digests) {
  const roots = [];
  const unknown = [];
  for (const digest of digests) {
    try {
      const bin = await binOutputOf(digest);
      roots.push({ digest, bin: bin === digest ? null : bin });
    } catch (err) {
      // The boot goes on without a sibling: a path from another cache
      // has none, and an index that is down is no reason to refuse it.
      log(`bin output of ${digest}: ${err.message}`);
      unknown.push(
        `${selection.get(digest)?.label ?? digest} (${err.message})`,
      );
      roots.push({ digest, bin: null });
    }
  }

  // The status line names each package whose programs may be missing.
  if (unknown.length > 0) {
    setNotes([
      ...notes,
      `the index could not say where the programs of ${unknown.join(", ")} are, so they may be missing`,
    ]);
  }
  return roots;
}

// Every store path the roots name, selection order, no duplicates.
function digestsOf(roots) {
  const digests = [];
  for (const { digest, bin } of roots) {
    for (const d of [digest, bin]) {
      if (d !== null && !digests.includes(d)) {
        digests.push(d);
      }
    }
  }
  return digests;
}

// Basenames of the digests the closure knows, in the order given.
function basenamesOf(closure, digests) {
  return digests
    .map((digest) => closure.get(digest))
    .filter((info) => info !== undefined)
    .map(basenameOf);
}

// How the status line starts when it names silent selections.
const SILENT_PREFIX = "no programs in ";

// Say which selections put nothing on PATH. A root is silent when
// neither it nor its bin sibling offers a program: nixpkgs splits many
// packages so the binaries live in a separate output, the index
// publishes the default one, and the sibling map does not know every
// split.
function reportSilent(vm, closure, roots) {
  const silent = roots
    .filter(({ digest, bin }) =>
      basenamesOf(
        closure,
        [digest, bin].filter((d) => d !== null),
      ).every((basename) => vm.programsOf(basename).length === 0),
    )
    .map(({ digest }) => basenamesOf(closure, [digest])[0] ?? digest);
  if (silent.length === 0) {
    return;
  }
  status.textContent =
    `${SILENT_PREFIX}${silent.join(", ")} — nixpkgs splits some packages so ` +
    `their binaries live in a separate output, and the index publishes the default one`;
}

// The site's GL driver for the selection so far, `closure` (digest ->
// narinfo) with `rootDigests` its roots, and what the reader is told
// about it (gldriver.js): { driver, note }, driver a store path or null.
// Every unkernel guest links a driver; it is fetched only once a program
// looks inside it.
async function glDriverFor(closure, rootDigests) {
  const basenames = [...closure.values()].map(basenameOf);
  const result = chooseDriver(basenames, await publishedDrivers());
  return {
    driver: result.driver?.storePath ?? null,
    note: driverNote(result, basenames, basenamesOf(closure, rootDigests)),
  };
}

// Say what the selection's GL programs lack (gldriver.js, driverNote),
// unless the status names silent selections.
function reportGl(note) {
  if (note === null || status.textContent.startsWith(SILENT_PREFIX)) {
    return;
  }
  status.textContent = note;
}

// Let the guest's X server draw with glamor when the selection so far,
// `closure`, may draw with GLX (gldriver.js, drawsWithGl), which needs
// it. Only the unkernel guest has an X server.
function allowGlamorFor(closure) {
  if (ENGINE !== Engine.UNKERNEL) {
    return;
  }
  if (drawsWithGl([...closure.values()].map(basenameOf))) {
    vm.allowGlamor();
  }
}

// Name the capabilities of an unkernel guest's store (lazy.js,
// capability): the X server, `glDriver`, the site's GL driver's store
// path or null, and `vulkanDriver`, the site's Vulkan driver's or null.
// Each one's closure is walked the first time the guest looks inside it,
// and never before: the Vulkan driver's when a program in a guest with
// Vulkan on loads the Vulkan loader, which reads its manifest. Each path
// joins the store, its listing on its way, the moment the walk finds it.
function serveCapabilities(store, glDriver, vulkanDriver) {
  const roots = [X11_SERVER, glDriver, vulkanDriver].filter(
    (storePath) => storePath !== null,
  );
  for (const storePath of roots) {
    store.capability(storePath.slice(STORE_PREFIX.length), async (join) => {
      const started = performance.now();
      const digest = digestOfInfo({ storePath });
      const walked = await walkRoots(
        [digest],
        (n, info) => {
          served.listings.of(info);
          join([info]);
        },
        mounted,
      );
      const ms = Math.round(performance.now() - started);
      log(
        `capability: ${storePath} (${walked.size} paths, walked in ${ms} ms) on first use`,
      );
    });
  }
}

// The union of every selected root's runtime closure, in one map. Roots
// that share a glibc fetch it once.
async function walkRoots(digests, onProgress, known = new Map()) {
  const closure = new Map(known);
  for (const digest of digests) {
    const one = await walkClosure(
      digest,
      (n, info) => onProgress(closure.size + n, info),
      closure,
    );
    for (const [key, info] of one) {
      closure.set(key, info);
    }
  }
  // Only what this walk added; the caller already has the rest.
  for (const key of known.keys()) {
    closure.delete(key);
  }
  return closure;
}

// The closure as a table, largest unpacked size first.
function renderClosure(closure) {
  const infos = [...closure.values()].sort((a, b) => b.narSize - a.narSize);

  const table = document.createElement("table");
  const head = table.insertRow();
  for (const [label, cls] of [
    ["store path", "path"],
    ["download", "size"],
    ["unpacked", "size"],
  ]) {
    const th = document.createElement("th");
    th.textContent = label;
    th.className = cls;
    head.append(th);
  }

  for (const info of infos) {
    const row = table.insertRow();
    for (const [text, cls] of [
      [info.storePath, "path"],
      [humanBytes(info.fileSize), "size"],
      [humanBytes(info.narSize), "size"],
    ]) {
      const td = row.insertCell();
      td.textContent = text;
      td.className = cls;
    }
  }

  result.replaceChildren(table);
}

// A booted VM cannot be replaced in place: the emscripten module owns
// its worker pool and linear memory for the life of the page. So a
// second boot restarts the page instead, at a URL that describes the
// new selection and asks for it to start straight away.
//
// Where the page's boot is (boot-button.js).
let bootState = BootState.IDLE;
let vm = null;
// Everything the running guest already has, so a later addition only
// fetches what is new.
let mounted = new Map();

// The digests of every package selected into the guest, at its boot and
// by additions since.
const guestRoots = [];

// The strip under the terminal that says what the guest is waiting on
// (activity.js): a download, or a program that opens windows starting.
const activity = activityStrip({
  element: document.getElementById("console-activity"),
  windowCount: () => desktopElement.querySelectorAll(".wland-window").length,
  screen: () => vm?.terminal?.buffer.active.type,
  isRunning: (program) =>
    vm?.isRunning === undefined
      ? Promise.resolve(false)
      : vm.isRunning(program),
});

// The programs of the selected packages that open windows, each judged
// by its own closure (activity.js, opensWindows).
function windowPrograms() {
  const programs = new Set();
  if (vm?.programsOf === undefined) {
    return programs;
  }
  for (const digest of new Set(guestRoots)) {
    const own = reachable(mounted, [digest]);
    const root = own.get(digest);
    if (
      root === undefined ||
      !opensWindows([...own.values()].map(basenameOf))
    ) {
      continue;
    }
    for (const name of vm.programsOf(basenameOf(root))) {
      programs.add(name);
    }
  }
  return programs;
}

// A command line entered at the guest's shell: if its program opens
// windows, the strip says it is starting until its first window.
function commandEntered(line) {
  const program = commandProgram(line);
  if (program === null || !windowPrograms().has(program)) {
    return;
  }
  log(`waiting for ${program}'s first window`);
  activity.started(program, commandJob(line));
}

// How the guest started, for the report.
let bootMode = "not started";

// Start over in a fresh page that boots the selection as it opens. The
// link differs from the address, which lost boot=1 when the boot
// started, so going there loads a new page. A reload called after it
// cancelled that navigation and reloaded the old address.
function reboot() {
  location.href = link({ boot: true });
}

// ---------- a closure served on first use ----------

// The progress row for the paths that download on first use. Its label
// links to the Downloads setting, where a reader who would rather wait
// once at the boot can choose that instead.
const FIRST_USE_ROW = [
  "on first use",
  {
    href: "#downloads",
    title: "Downloads setting: when the rest of the closure downloads",
  },
];

// The closure an unkernel guest is served through the lazy store
// (lazy.js, downloads.js), for the life of the guest it booted with;
// null for a qemu guest, which booted with its whole closure written.
let served = null;

// The digests selected so far, which a lazily fetched path is checked
// against: a selected path built for another system is refused
// (checkSystem).
let selectedDigests = [];

const digestOfInfo = (info) => basenameOf(info).slice(0, DIGEST_LENGTH);

// The paths a boot or addition fetches before it is done: the selected
// ones, whose programs are linked onto PATH from their listings and
// whose NARs say whether one is a GL driver of the reader's own
// (unkernel.js); with downloads set to all, every path the selection
// brought. A capability's paths are never among them.
function eagerOf(infos, rootDigests) {
  if (downloads.mode === Downloads.ALL) {
    return infos;
  }
  return infos.filter((info) => rootDigests.includes(digestOfInfo(info)));
}

// What `infos` cost to download, in compressed bytes, as the narinfos
// price each path; a file the link names counts from when its download
// learns its size (fetchPath).
const sizeOf = (infos) => infos.reduce((sum, info) => sum + info.fileSize, 0);

// Fetch the eager paths through the store. A selected path is touched,
// which starts all its references in the background as well, since the
// reader is about to run it; the rest of a closure downloaded whole
// waits for room like any background fetch.
function fetchEager(store, eager, rootDigests) {
  return Promise.all(
    eager.map((info) =>
      rootDigests.includes(digestOfInfo(info))
        ? store.touch(basenameOf(info), References.ALL)
        : store.ensure(basenameOf(info), Priority.PREFETCH),
    ),
  );
}

// How long a boot or an addition waits, once its selected packages are
// in, for the listings still on their way. A listing is a few
// kilobytes, fetched while the closure is walked, so nearly all are in
// by then; the wait is for the farm, which takes every listed path's
// programs (share.js, offer). One that comes later is linked when it
// arrives, and one that never comes leaves its path to be downloaded
// whole when the guest touches it.
const LISTINGS_GRACE_MS = 2000;

// The NAR listings of a lazily served closure (listing.js), fetched a
// few at a time, each once, from the moment the walk finds its path.
function newListings() {
  return listingFetcher({
    fetchOne: fetchListing,
    concurrency: FETCH_CONCURRENCY,
  });
}

// A store for the guest `vmPromise` resolves to, and the progress rows
// its downloads count into. A boot sets the rows up and an addition
// replaces them (show), since each has a panel of its own. `listings`
// gives the store each path's NAR listing.
function serveLazily(vmPromise, listings) {
  // { selected, closure, eager: Set of basenames, eagerInfos }: the row
  // of what the boot or addition waits for, the row of the selection's
  // whole closure or null for none, and the paths that count into the
  // first, by basename and as narinfos.
  let rows = null;
  let telemetry = null;
  // Compressed bytes read for the closure, from the network or the
  // Cache API, retries taken back.
  let streamed = 0;

  // Every download of the selection's counts into the closure's row,
  // and the eager ones into the row the boot waits on as well. A
  // capability's downloads count into neither: they show on the strip
  // under the terminal.
  function count(info, bytes) {
    streamed += bytes;
    const basename = basenameOf(info);
    if (store.origin(basename) === PathOrigin.SELECTION) {
      rows.closure?.add(bytes);
    }
    if (rows.eager.has(basename)) {
      rows.selected.add(bytes);
    }
  }

  // The rows' totals. Called when the rows are shown, and again when a
  // file's download learns the file's size.
  function total() {
    rows.selected.setTotal(sizeOf(rows.eagerInfos));
    rows.closure?.setTotal(store.stats(PathOrigin.SELECTION).bytes);
  }

  // The closure's row is done once every path of the selection is in:
  // called as each path is written, and when the rows are shown.
  function finished() {
    if (rows.closure === null) {
      return;
    }
    const { paths, writtenPaths } = store.stats(PathOrigin.SELECTION);
    if (writtenPaths === paths) {
      rows.closure.done(`all ${paths} paths`);
    }
  }

  const store = lazyStore({
    concurrency: NAR_CONCURRENCY,
    // A file the link names has no listing: it is one file, and the
    // store lists it as one (lazy.js, typeHint).
    listing: (info) => (info.file === undefined ? listings.of(info) : null),
    dropListing: forgetListing,
    async fetch(info) {
      // The strip under the terminal shows the download while it runs.
      const basename = basenameOf(info);
      activity.downloadStarted(basename, info.fileSize);
      try {
        const entries = await fetchPath(info, {
          onBytes: (bytes) => {
            count(info, bytes);
            activity.downloadBytes(basename, bytes);
          },
          onCacheRead: (result, bytes) => telemetry.cacheRead(result, bytes),
          onSize: () => {
            activity.downloadSized(basename, info.fileSize);
            total();
          },
        });
        checkSystem(info, entries, selectedDigests);
        return entries;
      } finally {
        activity.downloadEnded(basename);
      }
    },
    async write(basename, entries) {
      (await vmPromise).share.write(basename, entries);
    },
    onWritten: finished,
  });

  return {
    store,
    listings,
    // The bytes read so far, for window.trynix.downloads.
    streamed: () => streamed,

    // Offer each listed path's programs to the share as its listing
    // arrives. Resolves once every listing has arrived or failed.
    offer(infos) {
      return Promise.all(
        infos.map(async (info) => {
          const root = await store.list(basenameOf(info));
          if (root !== null) {
            (await vmPromise).share.offer(
              basenameOf(info),
              programsOfListing(root),
            );
          }
        }),
      );
    },
    // Count into these rows from now on: `selected` for the `eager`
    // infos, `closure` for everything the selection brought, which
    // starts at what has been downloaded already, or null for no such
    // row. `loadTelemetry` hears cache reads.
    show({ selected, closure, eager, loadTelemetry }) {
      rows = {
        selected,
        closure,
        eager: new Set(eager.map(basenameOf)),
        eagerInfos: eager,
      };
      telemetry = loadTelemetry;
      total();
      closure?.add(store.stats(PathOrigin.SELECTION).writtenBytes);
      finished();
    },
  };
}

// What the guest's closure has cost so far, for the tools in tools/
// (window.trynix.downloads): the closure in paths and compressed bytes,
// capabilities the guest has looked inside included, what of it has
// been written, and the compressed bytes read for it, from the network
// or, on a return visit, the Cache API. A qemu guest booted with
// everything downloaded and has written all of it.
function downloadStats() {
  if (served !== null) {
    return {
      mode: downloads.mode,
      ...served.store.stats(),
      streamedBytes: served.streamed(),
      listedPaths: served.listings.count(),
      listingBytes: served.listings.bytes(),
    };
  }
  const bytes = [...mounted.values()].reduce((sum, i) => sum + i.fileSize, 0);
  return {
    mode: Downloads.ALL,
    paths: mounted.size,
    bytes,
    writtenPaths: mounted.size,
    writtenBytes: bytes,
    streamedBytes: bytes,
  };
}

// ---------- the two engines ----------

// Each of these lays an engine's rows out in the progress panel and
// returns the function that starts the engine: fetch what the engine
// needs, bring a guest up to the point where the share is writable, and
// resolve to its handle (boot.js and unkernel.js return the same
// shape). `started` is called once the engine's inputs are in, with
// how the guest is starting: the analytics mode, the phrase the report
// uses, and the verb the page shows while the guest comes up.

// qemu: the engine, the guest image (kernel, initramfs, BIOS) and the
// snapshot the guest resumes from.
function qemuEngine(panel, telemetry) {
  const engineRow = panel.row("qemu engine");
  const guestRow = panel.row("guest image");
  const snapshotRow = panel.row("snapshot");

  return async function start(started) {
    const engineUrls = await assets([QEMU_MAIN, QEMU_WASM, QEMU_WORKER]);
    const engine = {
      main: engineUrls.get(QEMU_MAIN),
      // emscripten asks for files by bare name; hand back the
      // versioned URL when there is one.
      locate: (file) => engineUrls.get(`qemu/${file}`) ?? `qemu/${file}`,
    };

    // The wasm is not held by the page: the engine streams it from
    // the URL and the browser compiles it as it arrives (net.js says
    // why). This download only fills the HTTP cache, and the bar.
    const enginePromise = warmHttpCache(engineUrls.get(QEMU_WASM), {
      onTotal: (n) => engineRow.setTotal(n),
      onBytes: (n) => engineRow.add(n),
    }).then(() => engineRow.done());

    const machinePromise = fetch(await asset(MACHINE_URL)).then((res) => {
      if (!res.ok) {
        throw new Error(`${MACHINE_URL}: HTTP ${res.status}`);
      }
      return res.json();
    });

    const guestPromise = Promise.all(
      GUEST_FILES.map(async (name) => [
        name,
        await fetchWithProgress(await asset(`guest/${name}`), {
          onBytes: (n) => guestRow.add(n),
          onCacheRead: telemetry.cacheRead,
        }),
      ]),
    ).then((entries) => {
      guestRow.done();
      return new Map(entries);
    });

    // The snapshot is optional: published, a visit resumes a guest that
    // is already up; absent, the same arguments cold-boot.
    const snapshotPromise = fetchWithProgress(await asset(SNAPSHOT_URL), {
      onTotal: (n) => snapshotRow.setTotal(n),
      onCacheRead: telemetry.cacheRead,
      onBytes: (n) => snapshotRow.add(n),
    }).then(
      (bytes) => {
        snapshotRow.done();
        return bytes;
      },
      () => {
        snapshotRow.done("none published — cold boot");
        return null;
      },
    );

    // The guest files and the snapshot are handed over rather than
    // kept.
    const [, guestFiles, machine, snapshot] = await Promise.all([
      enginePromise,
      guestPromise,
      machinePromise,
      snapshotPromise,
    ]);
    const resuming = snapshot !== null;
    started({
      mode: resuming ? BootMode.SNAPSHOT : BootMode.COLD,
      described: resuming ? "resumed from the snapshot" : "cold booted",
      verb: resuming ? "resuming" : "booting",
    });
    log(
      resuming
        ? "engine instantiated; the guest will resume from the snapshot"
        : "no snapshot; the guest will cold boot",
    );
    return startVM({
      guestFiles,
      machine,
      snapshot,
      terminalElement,
      keyBarElement,
      engine,
    });
  };
}

// unkernel: the kernel, which carries its own base system. There is no
// guest image and no snapshot to fetch, since the kernel boots faster
// than a snapshot loads.
function unkernelEngine(panel) {
  const engineRow = panel.row("unkernel engine");

  return async function start(started) {
    // The kernel for the count this boot asks for (cpus.js).
    const kernelFile = kernelPath(cpus.count);
    const urls = await assets([
      UNKERNEL_MAIN,
      kernelFile,
      UNKERNEL_GL,
      UNKERNEL_VK,
    ]);

    // The kernel is not held by the page: the SDK streams the wasm from
    // the URL and the browser compiles as the bytes arrive. This
    // download fills the HTTP cache, and the bar.
    await warmHttpCache(urls.get(kernelFile), {
      onTotal: (n) => engineRow.setTotal(n),
      onBytes: (n) => engineRow.add(n),
    });
    engineRow.done();

    started({
      mode: BootMode.UNKERNEL,
      described: "booted on unkernel",
      verb: "booting",
    });
    consoleTty.textContent = "pts/0";
    log(`unkernel memory: ${memory.mib} MiB (${memory.why})`);
    log(`unkernel CPUs: ${cpus.count} (${cpus.why})`);
    log(
      network.mode === Network.ON
        ? `unkernel network: through ${network.relay} (${network.why})`
        : `unkernel network: off (${network.why})`,
    );
    // The Vulkan switch is read only once the default is settled.
    await vulkanSettled;
    log(
      `unkernel Vulkan: ${vulkan.mode === Vulkan.ON ? "on" : "off"} (${vulkan.why})`,
    );
    const vm = await startUnkernel({
      terminalElement,
      keyBarElement,
      consoleElement,
      desktopElement,
      soundControl,
      soundPosition: linkedSound ?? Sound.ON,
      onSoundSwitch: (position) => {
        linkedSound = position === Sound.ON ? null : position;
        history.replaceState(null, "", link());
      },
      windowsButton,
      memory: { mib: memory.mib, fallbacks: fallbacksBelow(memory.mib) },
      cpus: cpus.count,
      net: netSpec(network),
      vulkan: vulkan.mode,
      engine: {
        main: urls.get(UNKERNEL_MAIN),
        kernel: urls.get(kernelFile),
        gl: urls.get(UNKERNEL_GL),
        vk: urls.get(UNKERNEL_VK),
      },
    });
    log("unkernel booted");
    memoryStatus.textContent =
      vm.memoryMiB === memory.mib
        ? `This guest booted with ${memoryLabel(vm.memoryMiB)}.`
        : `This guest booted with ${memoryLabel(vm.memoryMiB)}: the browser could not set aside ${memoryLabel(memory.mib)}.`;
    return vm;
  };
}

// Fetch one path of the guest's store: a closure path's NAR from the
// cache that served its narinfo, or a file the link names from its own
// host (files.js). A file's size is unknown until its download learns
// it; it then becomes the file's fileSize, and onSize() hears of it. A
// file that cannot be fetched says why on its chip and the status line.
async function fetchPath(info, { onBytes, onCacheRead, onSize }) {
  if (info.file === undefined) {
    return fetchNar(info, onBytes, onCacheRead);
  }

  const { url } = info.file;
  try {
    const entries = await fetchFile(info, {
      onBytes,
      onCacheRead,
      onSize: (size) => {
        info.fileSize = size;
        onSize();
      },
    });
    if (fileFailures.delete(url)) {
      render();
    }
    return entries;
  } catch (err) {
    fileFailures.set(url, err.message);
    render();
    throw err;
  }
}

// Refuse a selected store path whose programs were built for a system
// this page's engine does not run, naming the engine that does.
//
// Only the roots are looked at. A dependency is built for the system
// its root was, and the roots are where a reader's pasted path lands.
function checkSystem(info, entries, rootDigests) {
  const digest = basenameOf(info).slice(0, DIGEST_LENGTH);
  if (!rootDigests.includes(digest)) {
    return;
  }

  const built = foreignSystem(entries, SYSTEM);
  if (built === null) {
    return;
  }
  throw new Error(
    `${info.storePath} is built for ${built}, and the ${ENGINE} engine runs ${SYSTEM}; open the page with engine=${engineFor(built)} to run it`,
  );
}

// The boot flow. The engine's own files (for qemu the engine, the
// guest image and the snapshot; for unkernel the kernel) and the
// closure download in parallel under one progress panel; the engine
// is started the moment its inputs are in, and every NAR is written
// into the share as it lands, while the rest are still on their way.
// When the last one is in, the guest is let run and the terminal goes
// live.
//
// Resolves to null once the guest is at its prompt, or to why the boot
// did not get there, in the words the page shows it with: the status
// line for a boot the page cannot start, the progress row for one that
// failed. The boot tool answers with it (page.boot).
async function boot() {
  // Capture the requested selection before asynchronous work can change it.
  const entries = [...selection.values()];
  const telemetry = createLoadTelemetry(entries, LoadOperation.BOOT);
  let stage = LoadStage.CLOSURE;
  let mode = BootMode.UNKNOWN;
  // Whether this boot started its engine, which the page then holds for
  // its life whether or not the guest runs.
  let engineStarted = false;

  // The qemu engine is threaded, and its threads need SharedArrayBuffer,
  // which a browser only hands to a cross-origin isolated page. Say so
  // before anything downloads: without this the closure is fetched and
  // the engine instantiated, and the run dies seconds later on a
  // missing global, with nothing on the page to say why.
  if (ENGINE === Engine.QEMU && !globalThis.crossOriginIsolated) {
    telemetry.finish(LoadStage.ISOLATION);
    log("not cross-origin isolated: SharedArrayBuffer is unavailable");
    status.textContent =
      "not cross-origin isolated, so SharedArrayBuffer is missing and the engine cannot start — reload once, and if that does not help the browser is blocking the service worker that sets the headers";
    return status.textContent;
  }

  // unkernel's kernel switches tasks by suspending WebAssembly, which
  // needs JSPI. The page only picks unkernel by itself where the
  // browser has JSPI (engine.js), so this is a link that named the
  // engine, opened in a browser that cannot run it.
  if (ENGINE === Engine.UNKERNEL && !hasJspi()) {
    telemetry.finish(LoadStage.ENGINE);
    log("no JSPI: WebAssembly.Suspending is unavailable");
    status.textContent =
      "this browser cannot suspend WebAssembly (JSPI), which the unkernel engine needs; Chrome 137, Firefox 153 and Safari 27 have it. The x86_64 guest runs here: choose it under Settings";
    return status.textContent;
  }

  // The boot is under way from here, before it waits on anything, so
  // every redraw until its guest runs keeps the button disabled.
  bootState = BootState.BOOTING;

  // The boot a link asked for has started: boot=1 leaves the address,
  // so a reload from here on offers the boot rather than starting a
  // second one, and the status line stops saying the boot waits.
  linkedBoot = false;
  notes = notes.filter((note) => note !== WAITING_FOR_ISOLATION);
  render();

  bootSection.hidden = false;
  consoleVeil.hidden = false;
  consoleSpinner.hidden = false;
  consoleNote.textContent = "fetching…";
  const panel = new ProgressPanel(bootProgress);

  // Served lazily, the boot waits for the selected packages alone and
  // the rest of the closure arrives as the guest asks for it; the last
  // row counts the whole closure, and goes on after the shell is up.
  // The unkernel guest's store is served through the lazy store either
  // way, since its capabilities arrive on first use whatever the
  // setting (serveCapabilities).
  const lazily = downloads.mode === Downloads.LAZY;
  const throughStore = ENGINE === Engine.UNKERNEL;
  log(`downloads: ${downloads.mode} (${downloads.why})`);

  const walkRow = panel.row("closure walk");
  const signatureRow = panel.row("signatures");
  const startEngine =
    ENGINE === Engine.UNKERNEL
      ? unkernelEngine(panel)
      : qemuEngine(panel, telemetry);
  const closureRow = panel.row(lazily ? "selected packages" : "closure");
  const vmRow = panel.row("virtual machine");
  const firstUseRow = lazily ? panel.row(...FIRST_USE_ROW) : null;

  try {
    const roots = await rootsOf(entries.map((entry) => entry.digest));
    const rootDigests = digestsOf(roots);
    guestRoots.push(...rootDigests);

    // Served lazily, each path's listing is on its way the moment the
    // walk finds the path. With downloads set to all, the listings are
    // the capabilities' alone.
    const listings = throughStore ? newListings() : null;
    const found = (info) => {
      if (lazily) {
        listings?.of(info);
      }
    };
    const closure = await walkRoots(rootDigests, (n, info) => {
      walkRow.note(`${n} narinfos`);
      found(info);
    });
    log(`closure: ${closure.size} paths from ${rootDigests.length} roots`);
    walkRow.done(`${closure.size} paths`);
    renderClosure(closure);
    const infos = [...closure.values()];

    // Signatures are checked against the configured keys. A path no key
    // vouches for is still booted — the reader chose the cache — but
    // the count is reported rather than hidden.
    const substituters = readSubstituters();
    const verdicts = await Promise.all(
      [...closure.values()].map((i) => verify(i, substituters)),
    );
    const unverifiable = verdicts.filter((v) => v === null).length;
    const unsigned = verdicts.filter((v) => v === false).length;
    if (unverifiable > 0) {
      signatureRow.done("this browser cannot check Ed25519");
    } else if (unsigned > 0) {
      signatureRow.fail(
        `${unsigned} of ${closure.size} unsigned by a known key`,
      );
    } else {
      signatureRow.done(`${closure.size} verified`);
    }

    // The files the link names, at the store paths fetchurl gives them
    // (files.js). The guest's store holds them beside the closure.
    const named = await Promise.all(linkedFiles.map(fileInfo));
    const stored = [...infos, ...named];

    stage = LoadStage.DOWNLOAD;
    // The engine starts as soon as its own inputs are in, without
    // waiting for the closure.
    let waiting = "booting";
    const vmPromise = startEngine((started) => {
      engineStarted = true;
      mode = started.mode;
      bootMode = started.described;
      waiting = started.verb;
    });

    // Each NAR goes into the share the moment it is parsed, and is
    // dropped from the page's hands right after. Nothing here ever
    // holds more than the few NARs in flight.
    let closurePromise;
    let offered = null;
    let gl = { driver: null, note: null };
    let vulkanDriver = null;
    if (throughStore) {
      // The selected packages now, and the rest of the closure as the
      // guest touches it (lazy.js), or before the shell with downloads
      // set to all. The X server and the GL and Vulkan drivers are
      // named, and nothing of them is fetched.
      selectedDigests = rootDigests;
      served = serveLazily(vmPromise, listings);
      served.store.add(stored);
      gl = await glDriverFor(closure, rootDigests);
      vulkanDriver = (await siteManifest()).vulkan;
      serveCapabilities(served.store, gl.driver, vulkanDriver);
      offered = lazily ? served.offer(infos) : null;
      const eager = eagerOf(stored, rootDigests);
      served.show({
        selected: closureRow,
        closure: firstUseRow,
        eager,
        loadTelemetry: telemetry,
      });
      closurePromise = fetchEager(served.store, eager, rootDigests).then(() => {
        closureRow.done();
        log(
          `selected packages written to the share; the other ${stored.length - eager.length} paths on first use`,
        );
      });
    } else {
      closureRow.setTotal(sizeOf(stored));
      closurePromise = mapConcurrent(stored, NAR_CONCURRENCY, async (info) => {
        const entries = await fetchPath(info, {
          onBytes: (n) => closureRow.add(n),
          onCacheRead: telemetry.cacheRead,
          onSize: () => closureRow.setTotal(sizeOf(stored)),
        });
        checkSystem(info, entries, rootDigests);
        const vm = await vmPromise;
        vm.share.write(basenameOf(info), entries);
      }).then(() => {
        closureRow.done();
        log("closure written to the share");
      });
    }
    // A NAR that fails while the engine is still starting has nobody
    // awaiting it yet. The await below reports the failure; this keeps
    // the same failure from also being logged as unhandled.
    closurePromise.catch(() => {});

    vm = await vmPromise;
    await closurePromise;
    await listed(offered);
    if (window.trynix !== undefined) {
      window.trynix.downloads = downloadStats;
    }

    consoleNote.textContent = `${waiting} the guest…`;
    // The bar fills when the guest is at its prompt; until then the row
    // says what the guest is doing, not that it is done.
    vmRow.note(`${waiting}…`);
    bootState = BootState.RUNNING;
    mounted = closure;

    stage = LoadStage.GUEST;
    allowGlamorFor(closure);
    const ready = vm.run(basenamesOf(closure, rootDigests), {
      store: served?.store,
      x11Server: X11_SERVER.slice(STORE_PREFIX.length),
      glDriver: gl.driver?.slice(STORE_PREFIX.length) ?? null,
      vulkanDriver: vulkanDriver?.slice(STORE_PREFIX.length) ?? null,
    });
    log("virtual machine running");
    reportSilent(vm, closure, roots);
    reportGl(gl.note);
    refreshBootButton();

    await ready;
    reportCpus(vm);
    telemetry.finish(LoadStage.READY, mode);
    log("guest at its prompt");
    vmRow.done("running");
    consoleVeil.hidden = true;

    // The link's command, typed as the reader would type it: it shows at
    // the prompt, lands in the shell's history, and Ctrl-C stops it. It
    // runs inside the guest, like anything the reader types there.
    if (linkedRun !== null) {
      log(`typing the link's command: ${linkedRun}`);
      vm.type(`${linkedRun}\n`);
    }

    // The strip under the terminal may show from now on, for a command
    // the link typed and for each one the reader enters. Only the aarch64
    // guest downloads on first use and opens windows.
    if (ENGINE === Engine.UNKERNEL) {
      activity.ready();
      if (linkedRun !== null) {
        commandEntered(linkedRun);
      }
      // What was sent since the last Enter, for a line pasted whole,
      // whose text the shell has not echoed onto the row yet.
      const typed = typedLines();
      vm.terminal.onData((data) => {
        const shown = enteredLine(vm.terminal);
        const screen = vm.terminal.buffer.active.type;
        const sent = typed.send(data, screen, shown);
        if (sent === null) {
          return;
        }
        const line = shown !== null && shown.trim() !== "" ? shown : sent;
        commandEntered(line);
      });
    }
    return null;
  } catch (err) {
    telemetry.finish(stage, mode);
    log(`boot failed: ${err.message}`);
    const reason = String(err);
    vmRow.fail(reason);
    // A boot that failed once its engine started leaves the engine in
    // the page, which cannot start a second one, so the button starts
    // over in a fresh page. One that failed before boots again here.
    bootState = engineStarted ? BootState.FAILED : BootState.IDLE;
    // The error is on the progress row. The status line goes back to
    // describing the selection, which names any path no cache holds.
    render();
    document.getElementById("debug").open = true;
    // The veil stays over the empty terminal, and says the boot is over
    // rather than still fetching.
    consoleSpinner.hidden = true;
    consoleNote.textContent = BOOT_FAILED_NOTE;
    return reason;
  }
}

// The button adds to a running guest, starts over in a fresh page after
// a boot that failed once its engine started, and otherwise boots.
bootButton.addEventListener("click", () => {
  if (bootState === BootState.RUNNING) {
    addToRunningVM();
    return;
  }
  if (bootState === BootState.FAILED) {
    reboot();
    return;
  }
  boot();
});

rebootLink.addEventListener("click", (event) => {
  event.preventDefault();
  reboot();
});

// Add whatever is selected to the guest that is already running.
//
// Nothing is rebooted and nothing is typed at the guest: the share is
// a directory in the emscripten filesystem, 9p passes the guest's
// lookups straight through to it, and the programs land as links in
// the one directory the guest already has on PATH. Only paths it does
// not already have are fetched.
//
// Resolves to null once the selection is in the guest, or to why the
// addition failed, in the words its progress row fails with. The boot
// tool answers with it, so an agent knows the addition needs a retry.
async function addToRunningVM() {
  // Count only new selected roots when extending an existing guest.
  const entries = [...selection.values()].filter(
    (entry) => !mounted.has(entry.digest),
  );
  const telemetry = createLoadTelemetry(entries, LoadOperation.ADD);
  let stage = LoadStage.CLOSURE;

  bootButton.disabled = true;
  const panel = new ProgressPanel(bootProgress);
  const row = panel.row("adding");

  try {
    const roots = await rootsOf([...selection.keys()]);
    const rootDigests = digestsOf(roots);

    // The roots this addition brings, which alone may take a program's
    // name from a package already in the guest, so the most recently
    // added package wins (the page's add note). Every selected root
    // used to, and the one selected last took each name it shared:
    // adding figlet switched which of two hellos booted together ran.
    const newRootDigests = rootDigests.filter(
      (digest) => !guestRoots.includes(digest),
    );
    guestRoots.push(...newRootDigests);

    const fresh = await walkRoots(
      rootDigests,
      (n) => row.note(`${n} narinfos`),
      mounted,
    );
    if (fresh.size === 0 && unfetchedSelections(rootDigests).length === 0) {
      telemetry.finish(LoadStage.READY);
      row.done("already there");
      refreshBootButton();
      return null;
    }

    stage = LoadStage.DOWNLOAD;
    if (served !== null) {
      await addLazily({
        fresh,
        roots,
        rootDigests,
        newRootDigests,
        panel,
        row,
        telemetry,
      });
      return null;
    }
    const infos = [...fresh.values()];
    row.setTotal(infos.reduce((sum, i) => sum + i.fileSize, 0));
    const unpacked = await mapConcurrent(
      infos,
      NAR_CONCURRENCY,
      async (info) => {
        const entries = await fetchNar(
          info,
          (n) => row.add(n),
          telemetry.cacheRead,
        );
        checkSystem(info, entries, rootDigests);
        return { basename: basenameOf(info), entries };
      },
    );

    for (const [digest, info] of fresh) {
      mounted.set(digest, info);
    }
    await vm.add(unpacked, basenamesOf(mounted, newRootDigests));
    reportSilent(vm, mounted, roots);
    telemetry.finish(LoadStage.READY);
    row.done(`${fresh.size} paths added`);
    renderClosure(mounted);
    return null;
  } catch (err) {
    telemetry.finish(stage);
    const reason = String(err);
    row.fail(reason);
    return reason;
  } finally {
    refreshBootButton();
  }
}

// Wait for the listings `offered` is offering, up to LISTINGS_GRACE_MS;
// nothing to wait for when it is null.
async function listed(offered) {
  if (offered === null) {
    return;
  }
  const late = await Promise.race([
    offered.then(() => false),
    pause(LISTINGS_GRACE_MS).then(() => true),
  ]);
  if (late) {
    log(
      `listings: still waiting after ${LISTINGS_GRACE_MS} ms; their programs join PATH as they arrive`,
    );
  }
}

// Selected paths a lazily served guest lists and has not fetched: a
// package selected after the boot that was in the closure already, as
// something another package needs. It is fetched, and its programs
// linked, as any new selection's are.
function unfetchedSelections(rootDigests) {
  if (served === null) {
    return [];
  }
  return rootDigests
    .map((digest) => mounted.get(digest))
    .filter(
      (info) => info !== undefined && !served.store.ready(basenameOf(info)),
    );
}

// Add to a guest whose closure is served through the lazy store, the
// unkernel guest. What the addition brings joins the closure the guest
// lists at once; the new selections are fetched before the page says
// they were added, and the rest arrives on first use, as at the boot,
// or before the page says so with downloads set to all.
// `newRootDigests` are the roots the guest did not have, whose programs
// take their names (addToRunningVM).
async function addLazily({
  fresh,
  roots,
  rootDigests,
  newRootDigests,
  panel,
  row,
  telemetry,
}) {
  const lazily = downloads.mode === Downloads.LAZY;
  const waiting = unfetchedSelections(rootDigests);
  served.store.add(fresh.values());
  for (const [digest, info] of fresh) {
    mounted.set(digest, info);
  }
  const offered = lazily ? served.offer([...fresh.values()]) : null;

  selectedDigests = rootDigests;
  const eager = [...eagerOf([...fresh.values()], rootDigests), ...waiting];
  served.show({
    selected: row,
    closure: lazily ? panel.row(...FIRST_USE_ROW) : null,
    eager,
    loadTelemetry: telemetry,
  });
  await fetchEager(served.store, eager, rootDigests);
  await listed(offered);

  // The X server may draw with glamor from now on if the selection may
  // draw with GLX, and the reader hears whether the site's GL driver
  // fits what was added.
  allowGlamorFor(mounted);
  await vm.add([], basenamesOf(mounted, newRootDigests), eager.map(basenameOf));
  reportSilent(vm, mounted, roots);
  reportGl((await glDriverFor(mounted, guestRoots)).note);
  telemetry.finish(LoadStage.READY);
  row.done(`${fresh.size} paths added, ${eager.length} fetched`);
  renderClosure(mounted);
}

// ---------- the report ----------

// Built when pressed, from what the page already has (report.js). The
// clipboard needs a secure context and a user gesture; when it is
// refused, the report replaces the log so it can be selected by hand.
const reportStatus = document.getElementById("report-status");
document.getElementById("copy-report").addEventListener("click", async () => {
  const report = buildReport({
    manifest: await manifest(),
    closure: mounted,
    terminal: vm?.terminal ?? null,
    transcript: window.trynix?.transcript() ?? "",
    boot: bootMode,
  });
  try {
    await navigator.clipboard.writeText(report);
    reportStatus.textContent = "copied";
  } catch {
    debugLog.textContent = report;
    reportStatus.textContent = "select it below and copy";
  }
});

// ---------- restoring a shared link ----------

// A package named without a version means "whatever the index has
// newest", which is what makes ?pkg=ripgrep a durable link.
async function restore({ pkgs, paths }, selectionMethod = SelectionMethod.URL) {
  const said = [];

  for (const path of paths) {
    const digest = digestFromPath(path);
    if (digest !== null) {
      select({
        digest,
        label: path.startsWith(STORE_PREFIX)
          ? path.slice(STORE_PREFIX.length)
          : path,
        storePath: path.startsWith(STORE_PREFIX) ? path : undefined,
      });
    }
  }

  // The whole version list, not only the versions with a build, so a
  // link asking for a version that exists and cannot boot is answered
  // with that fact instead of "not in the index".
  for (const { attr, version } of pkgs) {
    const versions = await versionRowsOf(attr);
    const hit =
      version === null
        ? versions.find(bootable)
        : versions.find((v) => v.version === version);

    // Three different misses, and the difference matters to whoever
    // sent the link.
    if (hit === undefined) {
      if (versions.length === 0) {
        said.push(`${attr} is not in the index`);
      } else if (version === null) {
        said.push(`no version of ${attr} can be booted here`);
      } else {
        said.push(`the index has no ${attr} ${version}`);
      }
      continue;
    }

    // A version nixpkgs shipped without a build for this system has no
    // store path to select, so the link cannot be honoured at all.
    if (!bootable(hit)) {
      said.push(
        `${attr} ${hit.version} shipped in nixpkgs with no ${SYSTEM} build, so there is nothing to fetch`,
      );
      continue;
    }

    select(entryOf(hit, selectionMethod));
  }

  if (said.length > 0) {
    setNotes(said);
  }
}

// The opening link is restored. The address goes back to describing
// the selection, and the boot the link asked for starts, or waits for
// the shim's reload (isolation.js, linkBootOf).
function restored() {
  opening = null;
  const start = linkBootOf({
    asked: linkedBoot,
    selected: selection.size,
    isolation: ISOLATION,
  });

  // No boot: nothing for boot=1 to start, so it leaves the address.
  if (start === LinkBoot.NONE) {
    linkedBoot = false;
    render();
    return;
  }

  // The shim is about to reload the page, which would cut a boot short;
  // boot=1 stays in the address for the reloaded page.
  if (start === LinkBoot.AFTER_RELOAD) {
    setNotes([...notes, WAITING_FOR_ISOLATION]);
    return;
  }

  // Boot now: the page is isolated, or never will be, in which case the
  // boot says what it lacks or runs on one CPU.
  render();
  boot();
}

// The opening link could not be restored, because the index could not
// be read. The page says so, and the address keeps the link, boot=1
// included, so a reload tries again.
function unrestorable(err) {
  unrestored = opening;
  opening = null;
  log(`restoring the link failed: ${err.message}`);
  setNotes([
    ...notes,
    `the package index could not be read (${err.message}); reload to try again`,
  ]);
}

// Warm the cache while the reader is still choosing. The engine, the
// guest image and the snapshot are the same bytes for every boot and
// none of them depend on the selection, so they can be on their way
// before anything is picked. A second visit has them already, and the
// boot's own fetches then find everything in the cache and finish
// instantly. Failures are ignored: this is an optimisation, and the
// boot does its own fetching either way.
async function prefetch() {
  const warm = async (path, fetcher) => {
    try {
      await fetcher(await asset(path));
    } catch {
      // an optimisation that failed is not an error
    }
  };
  // unkernel has one file worth warming, the kernel for the count the
  // page has picked so far, which goes to the HTTP cache where the
  // SDK's own fetch finds it. A reader who then picks a count that
  // boots the other kernel waits for that kernel at boot.
  if (ENGINE === Engine.UNKERNEL) {
    warm(kernelPath(cpus.count), warmHttpCache);
    return;
  }

  // The wasm goes to the HTTP cache, where the engine's own fetch
  // finds it; the rest to the Cache API, where the page's do.
  warm(QEMU_WASM, warmHttpCache);
  warm(SNAPSHOT_URL, fetchWithProgress);
  for (const name of GUEST_FILES) {
    warm(`guest/${name}`, fetchWithProgress);
  }
}

const initial = readUrl();

// A link naming packages or paths holds the address until restore()
// has selected the link's packages and paths, and holds the link's
// boot=1 until a boot starts. Set before the first redraw, which
// applyCaches does.
if (initial.pkgs.length > 0 || initial.paths.length > 0) {
  opening = initial;
  linkedBoot = initial.boot;
}
applyCaches(initial.caches);

// Not while a boot is already starting. A reboot lands on ?boot=1 and
// the boot fetches these itself; racing it only doubles ~75 MB of
// engine and snapshot in flight, which is enough to make a fetch fail
// outright on a tab that is already holding a closure in memory.
//
// requestIdleCallback keeps the rest off the critical path on a slow
// device; not every browser has it.
if (!initial.boot) {
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(prefetch);
  } else {
    setTimeout(prefetch, 0);
  }
}
render();
if (opening !== null) {
  restore(initial).then(restored, unrestorable);
}

// The site build substitutes the derivation's own $out into STORE_PATH, so
// the footer names the store path serving the page. A local checkout still
// carries the placeholder, and the line stays hidden.
const STORE_PATH = "__STORE_PATH__";
if (!STORE_PATH.startsWith("__")) {
  document.getElementById("store-path-footer").textContent = STORE_PATH;
  document.getElementById("store").hidden = false;
}

// ---------- the tools an agent drives this page with ----------

// How the boot tool tells an agent to start over after a boot that
// failed once its engine started: a link that boots the selection in a
// fresh page as it opens.
function startOver() {
  const fresh = new URL(link({ boot: true }), location.href).href;
  return `open ${fresh} to start over in a fresh page`;
}

// The same operations the three lanes and the boot button perform,
// named and given argument schemas so an agent can call them instead
// of clicking (webmcp.js). Nothing new happens here: every one of
// these is the function the reader's click already runs.
const page = {
  state: () => ({
    booted: bootState === BootState.RUNNING,
    bootMode,
    // The guest this page boots: packages resolve to builds for this
    // system, and a store path has to be one.
    engine: ENGINE,
    system: SYSTEM,
    closurePaths: mounted.size,
    selection: [...selection.values()].map((entry) => ({
      attr: entry.attr ?? entry.named?.attr ?? null,
      version: entry.version ?? entry.named?.version ?? null,
      storePath: entry.storePath ?? null,
      // Whether a configured cache admits to holding it: false is the
      // one failure worth knowing about before a boot rather than
      // three seconds into one.
      // null rather than undefined, which JSON.stringify drops: a key
      // that is missing only while a probe is in flight is worse to
      // read than one that is explicitly unanswered.
      inCache: entry.held ?? null,
    })),
    caches: extraCaches,
    link: new URL(link(), location.href).href,
  }),

  search: (query, limit) => searchAttrs(query, limit),

  // Trimmed to what a caller choosing a version needs. The full row
  // carries sizes and a name the picker draws with, and none of that
  // helps an agent decide.
  versions: async (attr) =>
    (await versionRowsOf(attr)).map((row) => ({
      version: row.version,
      bootable: bootable(row),
      closureSize: row.closureSize,
    })),

  // An attribute named without a version means the newest the index
  // can boot, which is what restore() reads a missing version as, but
  // only when it is null rather than absent.
  select: ({ packages, storePaths }) =>
    restore(
      {
        pkgs: packages.map(({ attr, version = null }) => ({ attr, version })),
        paths: storePaths,
      },
      SelectionMethod.AGENT,
    ),

  // A guest that is already running takes the new paths without a
  // reboot, which is the same thing the button does once it is up. A
  // boot or an addition that fails says why, as the page does, so the
  // caller knows it failed; a failed addition can be retried by calling
  // boot again.
  async boot() {
    // A call made while a boot is under way answers at once.
    if (bootState === BootState.BOOTING) {
      return BOOT_UNDER_WAY;
    }

    // A boot that failed once its engine started left nothing running,
    // and the next guest needs a fresh page, which the tool cannot open
    // from inside this one.
    if (bootState === BootState.FAILED) {
      return `the last boot failed; ${startOver()}`;
    }

    // The button is disabled for a path no cache holds, so the tool
    // answers the same way instead of downloading toward a failure.
    const missing = unheld();
    if (missing.length > 0) {
      return `the boot did not start: ${missingNote(missing)}`;
    }
    if (bootState === BootState.RUNNING) {
      const failure = await addToRunningVM();
      if (failure !== null) {
        return `the addition failed: ${failure}; call boot again to retry it`;
      }
      return `added to the running guest; ${mounted.size} paths mounted`;
    }
    const failure = await boot();
    if (failure === null) {
      return `booted; ${mounted.size} paths mounted`;
    }

    // A boot can fail once the page has started its engine, as when a
    // download fails or the guest's store cannot be linked at /nix.
    // Nothing runs after that, so the answer says how to start over.
    if (bootState === BootState.FAILED) {
      return `the boot failed: ${failure}; ${startOver()}`;
    }
    return `the boot did not start: ${failure}`;
  },

  // The caches box under Settings, as an operation. A cache is reachable from a page
  // only if it allows cross-origin reads, and every path it serves is
  // still checked against the key given here before it is booted.
  caches(list) {
    applyCaches(list);
    reprobe();
    return page.state();
  },

  guest: () => window.trynix ?? null,
};

registerTools(page, ENGINE);
