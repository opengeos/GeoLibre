// Preload for coverage runs (see scripts/coverage-check.mjs). tsx switches on
// source maps for every loaded file, dependencies included, and Node then writes
// each of those maps into every test process's coverage file. Dependencies make
// up about half of that data. The repo's own maps stay on for stack traces.
import module from "node:module";

module.setSourceMapsSupport(true, { nodeModules: false, generatedCode: false });
