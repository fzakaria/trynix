# Vendored browser dependencies, pinned by hash and served same-origin.
# Same-origin is required: the page is cross-origin isolated
# (COOP/COEP, for SharedArrayBuffer), and every cross-origin subresource
# would need CORP headers we do not control on a CDN.
#
# xterm-pty is a UMD bundle exposing the openpty global: the line
# discipline, pinned to the version whose emscripten-pty.js the
# qemu-wasm build linked against. xzwasm exposes the xzwasm global
# with XzReadableStream, loaded by the page; crabz2 is an ES module the
# site imports the first time it meets a bzip2 path, which for most
# boots is never: the cache serves bzip2 for the oldest paths, xz for
# most of them and zstd for the newest. The zstd decoder is not here:
# it is zstd's own, built from source (nix/unzstd-wasm.nix).
# coi-serviceworker injects the COOP/COEP headers on hosts that cannot
# set them (GitHub Pages).
#
# unkernel is the second engine (site/js/engine.js): a Linux kernel
# compiled to wasm, with its JavaScript SDK. The npm package carries
# the kernel prebuilt, base system included, so unlike the qemu engine
# there is nothing to build out of band and nothing to publish.
#
# wland is the Wayland compositor the page runs for GUI programs in
# the unkernel guest (docs/gui.md): its browser modules. Its wasm core
# (nix/wland-wasm.nix) and its relay, the guest half (nix/wlandr.nix),
# are built from the commit this release was published from, with the
# patches trynix carries.
{ pkgs }:
let
  wlandWasm = import ./wland-wasm.nix { inherit pkgs; };

  npm =
    name: version: sha256:
    pkgs.fetchurl {
      url = "https://registry.npmjs.org/${name}/-/${name}-${version}.tgz";
      inherit sha256;
    };

  xtermPty = npm "xterm-pty" "0.10.1" "0jj3m2lhnvxk65b0mwa5f1dpfq22ilsyw6b61rn51ccs9kyk276a";
  xzwasm = npm "xzwasm" "0.1.2" "18zc8z5hfy34cy3z7a5baz07hccl2y0y17y7qsxiy4wsw8v6ig7n";
  crabz2 = npm "crabz2" "0.4.0" "1iy7ihsc536zqbjkysh11l55sxk2mb5ibbpf5b7jpn0md84ws3p1";
  coi = npm "coi-serviceworker" "0.1.7" "05ln49m3gfi5x71azfbvmb0ww13ii2xmvkr3x46j45g2913nsm3a";
  ghostty =
    npm "ghostty-web" "0.4.0-next.20.g1858a59"
      "18gi29xv0f4qnc4znqpb6id2xvv745gyj3i9mabfggg0gkf6nd7g";
  # The release kwvk, the guest's Vulkan driver the site serves, is built
  # from (nix/kwvk.nix): the driver and the SDK's renderer speak one
  # protocol, so the two move together.
  unkernelVersion = (import ./kwvk.nix { inherit pkgs; }).version;
  unkernel = npm "unkernel" unkernelVersion "09j9l9w5ygw9kbhi68q2dd9iwjlbl21gz43s9cbn7afbcqn0y58b";
  wland = npm "wland" "0.1.0-261124-3c987e5" "04baraili99mgag86icmzvrcdn413yl4gpps96d5v704wg7yp767";

  # The modules the compositor's browser entry (client.mjs) imports,
  # directly or through each other. The package's Node entry, its CLI
  # and the prebuilt relays stay behind.
  wlandModules = [
    "client"
    "engine"
    "view"
    "input"
    "wm"
    "clipboard"
    "link-ws"
    "link-stream"
    "remote-core"
    "present"
    "dnd"
  ];

  # Writes unkernel's several-CPU kernel out of its package's kernel
  # file, with the function the SDK itself calls in the page.
  deriveSmp = pkgs.writeText "derive-smp.mjs" ''
    import { readFile, writeFile } from "node:fs/promises";

    const [sdk, bundle, out] = process.argv.slice(2);
    const { smpKernelFromBundle } = await import(sdk);

    const smp = await smpKernelFromBundle(new Uint8Array(await readFile(bundle)));
    if (smp === undefined) {
      throw new Error("the kernel file carries no several-CPU kernel");
    }
    await writeFile(out, smp);
  '';
in
pkgs.runCommand "trynix-js-vendor" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
  mkdir -p $out unpack
  tar -xzf ${xtermPty} -C unpack
  cp unpack/package/index.js $out/xterm-pty.js
  rm -r unpack/package

  # The readable build rather than the minified one, so the patch
  # applies: patches/xzwasm/ makes the decoder copy each chunk out of
  # its own memory before handing it on (the file says what went wrong
  # without it).
  tar -xzf ${xzwasm} -C unpack
  cp unpack/package/dist/package/xzwasm.js $out/xzwasm.js
  for patch in ${../patches/xzwasm}/*.patch; do
    patch -d $out -p1 < "$patch"
  done
  rm -r unpack/package

  # bzip2, which is what cache.nixos.org served before it moved to xz,
  # so the earliest years of nixpkgs are stored that way and nothing
  # since (hello 2.7 is bzip2, hello 2.8 is xz). A wasm decoder rather
  # than one of the pure-JS ones because the difference is not small:
  # measured over python3-3.2.3's closure, 281 MB unpacked, this decodes
  # at 16 MB/s against 1.4 for the quickest JS implementation on npm:
  # seventeen seconds of a boot against three minutes. The wasm sits
  # beside the module, which is where the wasm-bindgen glue looks for
  # it.
  tar -xzf ${crabz2} -C unpack
  cp unpack/package/crabz2.js unpack/package/crabz2_bg.wasm $out/
  rm -r unpack/package

  # The readable build, patched: patches/coi-serviceworker/ keeps the
  # worker from intercepting the engine's own .wasm, so the browser's
  # compiled-code cache works for returning visitors, and answers a
  # failed fetch with a network error instead of an uncaught TypeError.
  tar -xzf ${coi} -C unpack
  cp unpack/package/coi-serviceworker.js $out/coi-serviceworker.js
  for patch in ${../patches/coi-serviceworker}/*.patch; do
    patch -d $out -p1 < "$patch"
  done
  rm -r unpack/package

  # libghostty-vt compiled to wasm, with xterm.js-shaped bindings. The
  # wasm sits beside the module because that is where it looks for it.
  tar -xzf ${ghostty} -C unpack
  cp unpack/package/dist/ghostty-web.js $out/ghostty-web.js
  # A tiny stub the module dynamically imports on a Node-only readFile
  # fallback; copied so the browser's probe for it is a hit, not a 404.
  cp unpack/package/dist/__vite-browser-external-*.js $out/ 2>/dev/null || true
  cp unpack/package/ghostty-vt.wasm $out/ghostty-vt.wasm
  rm -r unpack/package

  # The SDK's browser entry, the chunk the entry imports as it loads,
  # and the kernel. The Node entry and the CLI stay behind: the
  # page never loads them. So does the Tailscale client
  # (_chunks/client.mjs), which the chunk imports only for a guest
  # given a tailnet, and the page gives none. The workers the SDK
  # starts are inlined in the entry as blobs, so there is no worker
  # file to place.
  tar -xzf ${unkernel} -C unpack
  mkdir -p $out/unkernel/_chunks
  cp unpack/package/dist/web.mjs $out/unkernel/web.mjs
  cp unpack/package/dist/_chunks/core.mjs $out/unkernel/_chunks/core.mjs
  cp unpack/package/dist/unkernel.wasm $out/unkernel/unkernel.wasm
  # The kernel for several CPUs. The package carries it as a binary
  # difference from the one-CPU kernel, and the SDK applies the
  # difference in the page at every boot on more than one CPU, about
  # 150 ms. The SDK's own function applies the difference here, once,
  # and the page fetches the result (site/js/cpus.js, kernelPath).
  node ${deriveSmp} "$out/unkernel/_chunks/core.mjs" \
    "$out/unkernel/unkernel.wasm" "$out/unkernel/unkernel-smp.wasm"
  # Guest GL's renderer: virglrenderer compiled to wasm, which the SDK
  # loads on the guest's first GL use and never before. virgl.mjs finds
  # its wasm next to itself.
  cp unpack/package/dist/virgl.mjs unpack/package/dist/virgl.wasm $out/unkernel/
  # Guest Vulkan's renderer (site/js/unkernel.js): the two chunks the
  # entry imports on the guest's first VkInstance, and the shader
  # translator, SPIR-V to WGSL, which the page names to the SDK by a
  # versioned URL. The renderer's code itself is in core.mjs.
  cp unpack/package/dist/_chunks/vk-host.mjs unpack/package/dist/_chunks/vk-shader.mjs \
    $out/unkernel/_chunks/
  cp unpack/package/dist/kwvk-naga.wasm $out/unkernel/
  # The licenses, and the notices of what the package carries that is
  # not unkernel's own: virgl.wasm's virglrenderer and kwvk-naga.wasm's
  # naga among them.
  cp unpack/package/LICENSE unpack/package/LICENSE-MIT unpack/package/THIRD-PARTY.md \
    $out/unkernel/
  # The version, for the benchmark history: a record of the unkernel
  # engine is named after the version the site carried
  # (tools/bench-history.py).
  echo ${unkernelVersion} > $out/unkernel/VERSION
  rm -r unpack/package

  # The compositor finds its wasm next to engine.mjs, where it is put:
  # the one built with trynix's patches, not the release's.
  tar -xzf ${wland} -C unpack
  mkdir -p $out/wland
  for module in ${pkgs.lib.concatStringsSep " " wlandModules}; do
    cp unpack/package/dist/$module.mjs $out/wland/
  done
  cp ${wlandWasm}/wland.wasm unpack/package/LICENSE $out/wland/
''
