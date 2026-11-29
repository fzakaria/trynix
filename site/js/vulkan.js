// Guest Vulkan's switch: whether a boot gives the guest kwvk, the
// Vulkan driver whose GPU is the page's WebGPU (unkernel.js, the vk
// option; docs/gui.md, "Vulkan programs").
//
// A link's vk=1 or vk=0 decides, and so does the reader's choice in the
// Settings lane, which goes into the link. With neither, it is on where
// the browser's WebGPU has a GPU and off elsewhere. With it on,
// programs that try Vulkan before GL draw through kwvk: mpv's default
// output plays a 24 frames a second clip in full on a GPU, its first
// frame about a second later than on GL, but at 7 to 10 frames a second
// on SwiftShader's software adapter, where GL gave 19 to 20
// (docs/gui.md, "Programs that prefer Vulkan"). So a software adapter
// keeps it off, and with no adapter a program would find no device.
// Off, the guest is as it was before guest Vulkan: no vk option reaches
// createKernel and no shell names the driver.

// The switch's positions, as a link writes them (url.js, `vk`).
export const Vulkan = Object.freeze({
  ON: "1",
  OFF: "0",
});

// A position as a link holds it, or null when the value is not one.
export function vulkanOf(value) {
  return Object.values(Vulkan).includes(value) ? value : null;
}

// What this browser's WebGPU gives the page, which kwvk's renderer
// draws with: a GPU, a software adapter such as SwiftShader, which works
// but is slow, or nothing.
export const Adapter = Object.freeze({
  HARDWARE: "hardware",
  SOFTWARE: "software",
  ABSENT: "absent",
});

// What the probe says when there is no adapter.
const NO_ADAPTER = Object.freeze({ kind: Adapter.ABSENT, name: "" });

// The position for the next boot, with why, for the log: the link's;
// with none in the link, on where `adapter`, the probe's answer, is a
// GPU, and off where the adapter draws in software or is absent.
// `adapter` is null until the probe has answered, which is off too: a
// boot waits for the answer (app.js), so only the Settings lane, drawn
// before the answer, ever shows that position.
export function pickVulkan({ linked, adapter }) {
  if (vulkanOf(linked) !== null) {
    return { mode: linked, why: "the link asks for it" };
  }
  if (adapter === null) {
    return { mode: Vulkan.OFF, why: "the default until WebGPU has answered" };
  }

  switch (adapter.kind) {
    case Adapter.HARDWARE:
      return {
        mode: Vulkan.ON,
        why: `the default with a GPU: ${adapter.name}`,
      };
    case Adapter.SOFTWARE:
      return {
        mode: Vulkan.OFF,
        why: "the default where WebGPU draws in software",
      };
    default:
      return { mode: Vulkan.OFF, why: "the default with no WebGPU adapter" };
  }
}

// Ask `gpu`, the browser's navigator.gpu or undefined, for an adapter,
// and return { kind, name }: an Adapter and the adapter's vendor and
// architecture as GPUAdapterInfo gives them. A browser with no WebGPU,
// one that gives none, and a request that throws all leave the renderer
// without one. Browsers mark a fallback adapter in its info now and on
// the adapter itself before.
export async function probeAdapter(gpu) {
  if (gpu === undefined) {
    return NO_ADAPTER;
  }

  let adapter;
  try {
    adapter = await gpu.requestAdapter();
  } catch {
    return NO_ADAPTER;
  }
  if (adapter === null) {
    return NO_ADAPTER;
  }

  const info = adapter.info ?? {};
  const fallback = info.isFallbackAdapter ?? adapter.isFallbackAdapter ?? false;
  const name = [info.vendor, info.architecture].filter(Boolean).join(" ");
  return { kind: fallback ? Adapter.SOFTWARE : Adapter.HARDWARE, name };
}

// How the status line colours its note on the adapter: good for a GPU,
// a warning for a software adapter, bad for none. The values are the
// note's data-tone in the page, which style.css colours.
export const Tone = Object.freeze({
  GOOD: "good",
  WARN: "warn",
  BAD: "bad",
});

// Where each browser ships WebGPU, by platform and GPU, with the flags
// that turn it on where it is not on by default: the W3C GPU for the
// Web working group's page, which engineers of every browser keep. The
// status line links to it for a reader whose adapter is missing or in
// software, by a label of its own, since its host is github.com.
export const WEBGPU_STATUS = Object.freeze({
  href: "https://github.com/gpuweb/gpuweb/wiki/Implementation-Status",
  label: "WebGPU in each browser",
});

// What the Settings lane says about the probe's answer: { text, tone,
// link }, the link a { href, label } or null when the text, naming a
// GPU, says it all.
export function adapterNote({ kind, name }) {
  switch (kind) {
    case Adapter.HARDWARE:
      return { text: `WebGPU adapter: ${name}.`, tone: Tone.GOOD, link: null };
    case Adapter.SOFTWARE:
      return {
        text: `WebGPU adapter: ${name}, in software, so Vulkan programs would be slow.`,
        tone: Tone.WARN,
        link: WEBGPU_STATUS,
      };
    default:
      return {
        text: "This browser has no WebGPU adapter, so programs would find no Vulkan device.",
        tone: Tone.BAD,
        link: WEBGPU_STATUS,
      };
  }
}

// Whether the reader can choose On: with no adapter, On would give
// programs no Vulkan device, so the lane offers only Off. A link that
// asks for Vulkan still boots with it, and its programs find no device.
export const canChooseOn = (kind) => kind !== Adapter.ABSENT;

// What createKernel gets for the switch at `vulkan`: nothing when off,
// so the SDK starts no Vulkan host; when on, the vk option naming the
// shader translator's wasm by `shaderWasm`, its versioned URL. The SDK
// asks for an adapter and fetches the renderer and the translator on
// the guest's first VkInstance and never before; with no adapter the
// load fails, the SDK logs why, and the driver answers the program
// VK_ERROR_INCOMPATIBLE_DRIVER.
export function kernelVulkan(vulkan, shaderWasm) {
  if (vulkan !== Vulkan.ON) {
    return {};
  }
  return { vk: { shaderWasm } };
}
