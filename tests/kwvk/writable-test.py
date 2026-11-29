"""Tests which storage buffers kwvk counts as written by the GPU, which
are the buffers the driver reads back into the guest after every wait
(patches/kwvk/0001): a buffer the shaders only read must not count,
whether or not its GLSL says `readonly`, and a buffer a shader stores
to, updates with an atomic or passes to a function must.

Each case compiles a shader from shaders/ with glslang and runs the
harness (harness.c, built against the patched icd.c) on the module. The
harness prints the driver's answer by the NonWritable decoration alone,
which is what the unpatched driver records, and the patched driver's.
The first is checked too, so a case whose two answers agree says the
patch is no longer what makes the difference.

    python3 writable-test.py <harness binary> <shaders dir> <work dir>
"""

import os
import subprocess
import sys

# The SPIR-V environment the shaders are compiled for.
TARGET_ENV = "vulkan1.2"

# The harness's two lines, by their first word.
DECORATED = "decorated:"
WRITTEN = "written:"

# Per case: the shader, the storage bindings ("set.binding") writable by
# the decoration alone, and the ones the patched driver counts as
# written.
CASES = {
    "bones": ("bones.vert", ["1.3", "1.4"], []),
    "writes": ("writes.frag", ["0.0", "0.1"], ["0.0"]),
    "atomic": ("atomic.comp", ["0.0"], ["0.0"]),
    "param": ("param.comp", ["0.0"], ["0.0"]),
}


def field(output, label):
    """The values on the harness's line that starts with `label`."""
    line = next(line for line in output.splitlines() if line.startswith(label))
    return line.split()[1:]


def run_case(harness, shaders, work, name, case):
    """Compile one case and ask the harness; returns a failure or None."""
    shader, decorated, written = case
    module = os.path.join(work, f"{name}.spv")

    # The module, as glslang compiles it for the program.
    subprocess.run(
        ["glslang", "-V", "--target-env", TARGET_ENV, "-o", module, os.path.join(shaders, shader)],
        check=True,
        capture_output=True,
    )

    # The driver's two answers.
    run = subprocess.run([harness, module], capture_output=True, text=True)
    if run.returncode != 0:
        return f"the harness exited {run.returncode}: {run.stderr.strip()}"
    got_decorated = field(run.stdout, DECORATED)
    got_written = field(run.stdout, WRITTEN)

    if sorted(got_decorated) != sorted(decorated):
        return f"writable by the decoration: {got_decorated}, want {decorated}"
    if sorted(got_written) != sorted(written):
        return f"written, as the driver records it: {got_written}, want {written}"
    return None


def main():
    harness, shaders, work = sys.argv[1:4]
    failed = 0
    for name, case in CASES.items():
        failure = run_case(harness, shaders, work, name, case)
        if failure is None:
            print(f"ok {name}")
            continue
        failed += 1
        print(f"FAIL {name}: {failure}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
