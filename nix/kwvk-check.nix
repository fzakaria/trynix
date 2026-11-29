# A check on the patch trynix carries for kwvk (patches/kwvk/0001):
# tests/kwvk/harness.c includes the patched icd.c whole and asks which
# storage buffers of a module the driver counts as written by the GPU,
# on modules glslang compiles from tests/kwvk/shaders/, and
# tests/kwvk/writable-test.py checks the answers. The harness is built
# for the system running the check, not the guest: the rule is plain C
# over words in memory, and runs the same on either.
{ pkgs, kwvk }:
let
  tests = ../tests/kwvk;
in
pkgs.runCommandCC "trynix-kwvk-writable-check"
  {
    nativeBuildInputs = [
      pkgs.glslang
      pkgs.python3
    ];
  }
  ''
    src=${kwvk.source}/vk/icd
    cc -O1 -w -I ${kwvk.headers} -I $src -D_GNU_SOURCE -DICD_C="\"$src/icd.c\"" \
      -o harness ${tests}/harness.c $src/link.c $src/wsi.c -lpthread -ldl -lm
    mkdir work
    python3 ${tests}/writable-test.py ./harness ${tests}/shaders work
    touch $out
  ''
