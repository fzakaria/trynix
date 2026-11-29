/* Asks kwvk which storage bindings of one SPIR-V module the GPU may
 * write. The patched icd.c is included whole, statics and all, and the
 * harness calls the two functions the driver's vkCreateShaderModule has
 * to choose between: spirv_writable(), which goes by the NonWritable
 * decoration alone, and spirv_gpu_written(), the patch's
 * (patches/kwvk/0001), which the driver records and reads back by.
 * Prints each answer on a line, every binding as "set.binding".
 *
 *   harness IN.spv */
#include ICD_C

/* The largest module the harness reads, in 32-bit words. */
#define MAX_WORDS (1 << 20)

/* The most writable bindings either function is asked to report. */
#define MAX_WRITABLE 64

/* Exit statuses: the module was read, or the arguments or the file
 * were not usable. */
enum {
	EXIT_OK = 0,
	EXIT_USAGE = 2,
};

/* One of the driver's two answers for a module. */
typedef int (*writable_fn)(const uint32_t *w, size_t nw, uint32_t *out, int cap);

/* Print `label` and the storage bindings `answer` calls writable, as
 * "set.binding", or "unknown" when the function cannot tell. */
static void print_writable(const char *label, writable_fn answer, const uint32_t *w, size_t nw)
{
	uint32_t out[MAX_WRITABLE];
	int n = answer(w, nw, out, MAX_WRITABLE);
	printf("%s", label);
	for (int i = 0; i < n; i++) {
		printf(" %u.%u", out[i] >> 16, out[i] & 0xffff);
	}
	if (n < 0) {
		printf(" unknown");
	}
	printf("\n");
}

int main(int argc, char **argv)
{
	if (argc != 2) {
		fprintf(stderr, "usage: %s IN.spv\n", argv[0]);
		return EXIT_USAGE;
	}

	/* The module, as the program would hand it to the driver. */
	FILE *f = fopen(argv[1], "rb");
	if (!f) {
		perror(argv[1]);
		return EXIT_USAGE;
	}
	static uint32_t w[MAX_WORDS];
	size_t nw = fread(w, sizeof w[0], MAX_WORDS, f);
	fclose(f);

	/* By the decoration alone, then as the patched driver records it. */
	print_writable("decorated:", spirv_writable, w, nw);
	print_writable("written:", spirv_gpu_written, w, nw);
	return EXIT_OK;
}
