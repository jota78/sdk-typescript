#!/usr/bin/env node
// Builds the package from the Rust bindings in wasm/ and the TypeScript wrapper in src/.
//
//   node scripts/build.mjs [--package main|legacy] [--variant release|test] [--pack]
//
// There are two packages, both built from the crate in wasm/. The main package,
// @iceroot-network/sdk (the default), ships two WebAssembly modules: the core module (recovery
// phrases, the keystore, the vote library and the profile) behind the root entries, and the ID
// module (the IceRoot chain's own formats) behind the `id` entry. The legacy package,
// @iceroot-network/sdk-legacy (--package legacy, in legacy/), ships the legacy module (the
// ownership proofs of Solar addresses, the one module with secp256k1). The packages share no
// state; the build checks that no entry of the main package reaches the other module's files,
// that the main package holds no legacy file and no secp256k1, and that the legacy package names
// none of the main package's files.
//
// Steps, for each module: compile the bindings for wasm32-unknown-unknown with that module's
// features; run wasm-bindgen for the web, Node and classic-script targets; optimize the module once
// with wasm-opt (the three targets share one .wasm). Then bundle the wrapper for each target
// with esbuild; check the isolation of the modules; emit the type declarations; write the
// embedded-bytes file of each module for contexts that cannot fetch it; write SHA256SUMS.
//
// The compile uses its own compiler flags (rustFlags below) and ignores RUSTFLAGS, so that every
// builder compiles the module the same way.
//
// The release variant writes dist/, which is what the package ships. The test variant writes
// build/test/dist/ with the test seams compiled in (reproducible signatures, and the keystore
// vectors' salts, nonces and lowered parameter floor), for the cross-checks against native Rust
// and the vectors only; it is never packed. --pack also writes the package tarball and its checksums
// to build/pack/.
//
// Builders need Rust with the wasm32-unknown-unknown target, the wasm-bindgen CLI at the exact
// version of the crate in wasm/Cargo.lock, and clang with the wasm32 target for libsecp256k1
// (set CC_wasm32_unknown_unknown and AR_wasm32_unknown_unknown to choose them). Consumers of the
// package need none of these.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import vm from "node:vm";

import * as esbuild from "esbuild";

import { wasmCompilerEnv } from "./wasm-env.mjs";
import { checkVersions } from "./version.mjs";

// The repository: the Rust crate, the toolchain in node_modules and the shared sources. `root` is
// the package being built: the repository itself, or its legacy/ directory.
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values: options } = parseArgs({
  options: {
    package: { type: "string", default: "main" },
    variant: { type: "string", default: "release" },
    pack: { type: "boolean", default: false },
  },
});
const variant = options.variant;
if (variant !== "release" && variant !== "test") {
  fail(`unknown variant ${variant}: use release or test`);
}
if (options.package !== "main" && options.package !== "legacy") {
  fail(`unknown package ${options.package}: use main or legacy`);
}
if (options.pack && variant !== "release") {
  fail("only the release variant is packed");
}
const isLegacy = options.package === "legacy";
const root = isLegacy ? join(repo, "legacy") : repo;

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// One version in every file that holds it: both packages, the lock files and wasm/Cargo.toml, which
// feeds bindingsVersion() while package.json feeds VERSION (scripts/version.mjs).
{
  const problems = checkVersions(repo);
  if (problems.length > 0) {
    fail(`the version is not the same everywhere (node scripts/bump.mjs <version> sets it):\n  ${problems.join("\n  ")}`);
  }
}
const outDir = join(root, variant === "release" ? "dist" : "build/test/dist");
const wasmDir = join(root, "build", variant, "wasm");
const crateDir = join(repo, "wasm");

// The modules of both packages. `features` are the crate's features per variant (default features are always
// off); `seams` are the exports of the test seams, which the test module must have and the release
// module must not; `iifeEntry` is the classic-script entry per variant. `nodeFeatures`, where a
// module has it, are the features of the module the Node build ships, which differs from the one
// the browser's builds (web and classic script) ship: the ID module's Node build has the
// validator's builders (`validator-builders`) and the browser's never has them.
const ALL_MODULES = [
  {
    key: "core",
    outName: "iceroot_sdk",
    iifeName: "iceroot-sdk",
    iifeGlobal: "IceRootSdk",
    iifeInner: "__icerootSdk",
    bytesGlobal: "IceRootSdkWasmBytes",
    features: { release: "core", test: "core,fixed-aux,keystore-testing" },
    seams: ["keystoreEncryptWithSaltAndNonce", "wasmMemory"],
    iifeEntry: { release: "iife.ts", test: "testing.ts" },
  },
  {
    key: "id",
    outName: "iceroot_sdk_id",
    iifeName: "iceroot-sdk-id",
    iifeGlobal: "IceRootSdkId",
    iifeInner: "__icerootSdkId",
    bytesGlobal: "IceRootSdkIdWasmBytes",
    features: { release: "id", test: "id,fixed-aux" },
    nodeFeatures: { release: "id,validator-builders", test: "id,fixed-aux,validator-builders" },
    seams: ["wasmMemory"],
    iifeEntry: { release: "iife-id.ts", test: "testing-id.ts" },
  },
  {
    key: "legacy",
    outName: "iceroot_sdk_legacy",
    iifeName: "iceroot-sdk-legacy",
    iifeGlobal: "IceRootSdkLegacy",
    iifeInner: "__icerootSdkLegacy",
    bytesGlobal: "IceRootSdkLegacyWasmBytes",
    features: { release: "legacy", test: "legacy,fixed-aux" },
    seams: ["signProofWithAux", "wasmMemory"],
    iifeEntry: { release: "iife.ts", test: "testing.ts" },
  },
];
// The modules of the package being built.
const MODULES = ALL_MODULES.filter((module) => (module.key === "legacy") === isLegacy);

// The exports of the validator's builders: the Node build of the ID module has them, no browser
// build (web, classic script) does, and neither does any file of the browser's JavaScript.
const VALIDATOR_EXPORTS = ["validatorRegister", "validatorUpdate", "validatorResign", "shareDeclare"];

// The builds of one module: the one build for every target, or (the ID module) one for the
// browser's targets and one for Node.
function buildsOf(module) {
  if (module.nodeFeatures === undefined) {
    return [{ tag: "", features: module.features[variant], targets: ["web", "node", "iife"] }];
  }
  return [
    { tag: "", features: module.features[variant], targets: ["web", "iife"] },
    { tag: ":node", features: module.nodeFeatures[variant], targets: ["node"] },
  ];
}

// The key of the optimized module that `target` ships.
function optimizedKey(module, target) {
  return module.nodeFeatures !== undefined && target === "node" ? `${module.key}:node` : module.key;
}

// The features rustc enables by default for wasm32-unknown-unknown. wasm-bindgen drops the
// target_features section, so wasm-opt is told the same set explicitly and never adds others.
const WASM_FEATURES = [
  "--enable-bulk-memory",
  "--enable-bulk-memory-opt",
  "--enable-multivalue",
  "--enable-mutable-globals",
  "--enable-nontrapping-float-to-int",
  "--enable-reference-types",
  "--enable-sign-ext",
];

async function main() {
  const tools = findTools();
  step(`building the ${variant} variant`);

  rmSync(wasmDir, { recursive: true, force: true });
  const optimized = new Map();
  for (const module of MODULES) {
    for (const build of buildsOf(module)) {
      const wasm = compileBindings(tools, module, build);
      runWasmBindgen(tools, module, build, wasm);
      optimized.set(`${module.key}${build.tag}`, optimize(tools, module, build));
    }
    checkTestSeam(module);
    checkValidatorSurface(module);
  }

  rmSync(outDir, { recursive: true, force: true });
  await bundle("web", optimized);
  await bundle("node", optimized);
  for (const module of MODULES) {
    await bundleClassicScript(module, optimized.get(module.key));
    writeEmbeddedBytes(module, optimized.get(module.key));
  }
  await bundleTauri();
  checkClassicScriptIsolation();
  if (variant === "release") {
    emitDeclarations();
  }
  checkPackageContents();
  if (!isLegacy) {
    checkBindingsVersion();
  }
  writeChecksums(outDir, listFiles(outDir), join(outDir, "SHA256SUMS"));
  report(optimized);

  if (options.pack) {
    pack();
  }
}

// Tools --------------------------------------------------------------------------------------

function findTools() {
  const lock = readFileSync(join(crateDir, "Cargo.lock"), "utf8");
  const locked = /\[\[package\]\]\nname = "wasm-bindgen"\nversion = "([^"]+)"/.exec(lock)?.[1];
  if (locked === undefined) {
    fail("wasm/Cargo.lock has no wasm-bindgen package");
  }
  const bindgen = process.env.WASM_BINDGEN ?? "wasm-bindgen";
  let bindgenVersion;
  try {
    bindgenVersion = output(bindgen, ["--version"]).trim().split(/\s+/)[1];
  } catch {
    bindgenVersion = undefined;
  }
  if (bindgenVersion !== locked) {
    fail(
      `wasm-bindgen ${bindgenVersion ?? "(not found)"} does not match the crate's ${locked}: ` +
        `cargo install wasm-bindgen-cli --version ${locked} --locked`,
    );
  }

  let compilerEnv;
  try {
    compilerEnv = wasmCompilerEnv();
  } catch (error) {
    fail(error.message);
  }

  const wasmOpt = join(repo, "node_modules", ".bin", "wasm-opt");
  if (!existsSync(wasmOpt)) {
    fail("wasm-opt is missing: run npm install");
  }
  return { bindgen, compilerEnv, wasmOpt };
}

// Rust and wasm-bindgen ----------------------------------------------------------------------

// The compiler flags of the WebAssembly compile:
// - sha2's compact backend: the fully unrolled SHA-256 and SHA-512 rounds cost about 16 KB of
//   module, and the one heavy use, a recovery phrase's PBKDF2, stays well under a second;
// - fixed names for the directories the sources come from (the Cargo home with the registry and
//   the git checkout of heartwood-core, sdk-rust next to this repository, and this repository), so
//   that the module's panic locations name no directory of the machine that built it.
// Two builds give the same bytes when they also use the same checkout paths: sdk-rust is a path
// dependency outside this workspace, and Cargo hashes its absolute path into the crates' symbols.
function rustFlags() {
  const remaps = new Map();
  const remap = (path, name) => {
    remaps.set(resolve(path), name);
    if (existsSync(path)) {
      remaps.set(realpathSync(path), name);
    }
  };
  remap(process.env.CARGO_HOME ?? join(homedir(), ".cargo"), "/cargo");
  remap(join(repo, "..", "sdk-rust"), "/sdk-rust");
  remap(repo, "/sdk-typescript");
  return [
    "--cfg",
    'sha2_backend_soft="compact"',
    ...[...remaps].map(([path, name]) => `--remap-path-prefix=${path}=${name}`),
  ];
}

function compileBindings(tools, module, build) {
  step(`compiling the ${module.key} module (${build.features}) for wasm32-unknown-unknown`);
  const targetDir = join(
    crateDir,
    "target",
    `${variant === "release" ? "release-build" : "test-build"}-${module.key}${build.tag.replace(":", "-")}`,
  );
  const args = [
    "build",
    "--release",
    "--lib",
    "--locked",
    "--target",
    "wasm32-unknown-unknown",
    "--target-dir",
    targetDir,
  ];
  args.push("--no-default-features", "--features", build.features);
  const env = { ...process.env, ...tools.compilerEnv, CARGO_ENCODED_RUSTFLAGS: rustFlags().join("\x1f") };
  delete env.RUSTFLAGS;
  run("cargo", args, { cwd: crateDir, env });
  return join(targetDir, "wasm32-unknown-unknown", "release", "iceroot_sdk_wasm.wasm");
}

const GLUE_TARGETS = [
  { name: "web", target: "web" },
  { name: "node", target: "experimental-nodejs-module" },
  { name: "iife", target: "no-modules" },
];

function runWasmBindgen(tools, module, build, wasm) {
  step(`generating the JavaScript glue of the ${module.key} module for ${build.targets.join(", ")}`);
  const glue = GLUE_TARGETS.filter(({ name }) => build.targets.includes(name));
  for (const { name, target } of glue) {
    run(tools.bindgen, ["--target", target, "--out-dir", join(wasmDir, name), "--out-name", module.outName, wasm]);
  }
  const first = readFileSync(join(wasmDir, glue[0].name, `${module.outName}_bg.wasm`));
  for (const { name } of glue) {
    if (!first.equals(readFileSync(join(wasmDir, name, `${module.outName}_bg.wasm`)))) {
      fail(`wasm-bindgen produced a different ${module.key} module for the ${name} target`);
    }
  }
}

function optimize(tools, module, build) {
  // Removing unused function arguments on each pass keeps both ID builds within the gzip budget.
  const passes = module.key === "id" ? ["-O1", "--dae"] : ["-Oz"];
  step(`optimizing the ${module.key} module${build.tag} with wasm-opt ${passes.join(" ")}`);
  const input = join(wasmDir, build.targets[0], `${module.outName}_bg.wasm`);
  const optimized = join(wasmDir, `${module.outName}_bg.opt${build.tag.replace(":", "-")}.wasm`);
  // --converge repeats the passes while the module still shrinks.
  run(tools.wasmOpt, [...passes, "--converge", ...WASM_FEATURES, input, "-o", optimized]);
  return optimized;
}

function checkTestSeam(module) {
  const glue = readFileSync(join(wasmDir, "web", `${module.outName}.js`), "utf8");
  for (const seam of module.seams) {
    const present = glue.includes(seam);
    if (variant === "release" && present) {
      fail(`the release ${module.key} module exports the test seam ${seam}`);
    }
    if (variant === "test" && !present) {
      fail(`the test ${module.key} module lacks the test seam ${seam}`);
    }
  }
}

// The validator's builders are in the Node build of the ID module and in no browser build: not in
// the WebAssembly glue of the web and classic-script targets (which names every export of the
// module), and the Node glue has all of them.
function checkValidatorSurface(module) {
  if (module.nodeFeatures === undefined) {
    return;
  }
  for (const target of ["web", "iife"]) {
    const glue = readFileSync(join(wasmDir, target, `${module.outName}.js`), "utf8");
    for (const name of VALIDATOR_EXPORTS) {
      if (glue.includes(name)) {
        fail(`the ${target} build of the ${module.key} module exports ${name}: a browser build has no validator function`);
      }
    }
  }
  const node = readFileSync(join(wasmDir, "node", `${module.outName}.js`), "utf8");
  for (const name of VALIDATOR_EXPORTS) {
    if (!node.includes(name)) {
      fail(`the node build of the ${module.key} module lacks ${name}`);
    }
  }
}

// Bundles ------------------------------------------------------------------------------------

function entryPoints() {
  if (isLegacy) {
    return { index: join(root, "src", variant === "release" ? "index.ts" : "testing.ts") };
  }
  return {
    index: join(root, "src", variant === "release" ? "index.ts" : "testing.ts"),
    vote: join(root, "src", "vote.ts"),
    keystore: join(root, "src", "keystore.ts"),
    id: join(root, "src", variant === "release" ? "id.ts" : "testing-id.ts"),
  };
}

// The classic-script build has one script per module: the root with the vote library and the
// keystore as namespaces (the test entry carries them too) and the ID entry; the legacy package's
// one script is its own entry.
function classicScriptEntry(module) {
  return join(root, "src", module.iifeEntry[variant]);
}

// Resolves the loader and the glue of one target. The glue stays a separate file next to the
// bundle, unchanged from wasm-bindgen, so bundlers see the usual new URL(..., import.meta.url).
// esbuild writes the path of an external file as it is given here. The core module's loader is
// shared by the root, vote and keystore entries, so it is in chunks/, one directory below its glue;
// the loaders of the other modules are in their one entry.
function targetPlugin(target) {
  return {
    name: `iceroot-${target}`,
    setup(build) {
      const glueOf = (key) => `./${ALL_MODULES.find((module) => module.key === key).outName}.js`;
      build.onResolve({ filter: /^#glue\/(web|node)$/ }, () => ({ path: `.${glueOf("core")}`, external: true }));
      build.onResolve({ filter: /^#glue-id\/(web|node)$/ }, () => ({ path: glueOf("id"), external: true }));
      build.onResolve({ filter: /^#glue-legacy\/(web|node)$/ }, () => ({ path: glueOf("legacy"), external: true }));
      // The validator's builders of the ID entry: in the Node build only.
      build.onResolve({ filter: /^#id-validator$/ }, () => ({
        path: join(repo, "src", target === "node" ? "id-validator.ts" : "id-validator-none.ts"),
      }));
      build.onResolve({ filter: /\/internal\/(id-)?loader\.js$/ }, (args) => {
        const kind = args.path.includes("id-loader") ? "id-loader" : "loader";
        return {
          path: join(dirname(args.importer), "internal", `${kind}${target === "web" ? "" : `-${target}`}.ts`),
        };
      });
    },
  };
}

function common() {
  return {
    bundle: true,
    target: "es2022",
    legalComments: "inline",
    logLevel: "warning",
    define: { __ICEROOT_SDK_VERSION__: JSON.stringify(pkg.version) },
    banner: { js: `/*! ${pkg.name} ${pkg.version} | ${pkg.license} */` },
  };
}

async function bundle(target, optimized) {
  step(`bundling the ${target} build`);
  const dir = join(outDir, target);
  const result = await esbuild.build({
    ...common(),
    absWorkingDir: root,
    entryPoints: entryPoints(),
    outdir: dir,
    format: "esm",
    platform: target === "node" ? "node" : "neutral",
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    metafile: true,
    plugins: [targetPlugin(target)],
  });
  for (const module of MODULES) {
    cpSync(join(wasmDir, target, `${module.outName}.js`), join(dir, `${module.outName}.js`));
    cpSync(optimized.get(optimizedKey(module, target)), join(dir, `${module.outName}_bg.wasm`));
  }
  checkIsolation(target, result.metafile);
}

// The two modules of the main package share nothing, and an application that does not import the
// ID entry must not even name the ID module's files (a bundler would emit the file it finds named).
// Reachability is read from the bundler's metafile: the files a root-side entry can import,
// statically, through its chunks, against the files of the ID entry. The legacy package has one
// module; checkPackageContents covers its isolation from the main package.
function checkIsolation(target, metafile) {
  if (MODULES.length < 2) {
    return;
  }
  const outputs = metafile.outputs;
  const reachable = (entry) => {
    const seen = new Set();
    const stack = [entry];
    const names = [];
    while (stack.length > 0) {
      const file = stack.pop();
      if (seen.has(file)) {
        continue;
      }
      seen.add(file);
      const output = outputs[file];
      if (output === undefined) {
        continue;
      }
      for (const edge of output.imports) {
        if (edge.external) {
          names.push(edge.path);
        } else {
          stack.push(edge.path);
        }
      }
    }
    return { files: [...seen].filter((file) => outputs[file] !== undefined), imports: names };
  };
  const entries = Object.entries(outputs).filter(([, output]) => output.entryPoint !== undefined);
  const moduleOf = (entryPoint) => {
    if (entryPoint.endsWith("/id.ts") || entryPoint.endsWith("/testing-id.ts")) {
      return 1;
    }
    return 0;
  };
  const names = (module) =>
    module.key === "core" ? [`${module.outName}.js`, `${module.outName}_bg.wasm`] : [module.outName];
  for (const [file, output] of entries) {
    const own = moduleOf(output.entryPoint);
    const others = MODULES.filter((_, index) => index !== own);
    const { files, imports } = reachable(file);
    for (const name of imports) {
      if (others.some((other) => basename(name) === `${other.outName}.js`)) {
        fail(`the ${target} entry ${file} imports the other module's glue ${name}`);
      }
    }
    for (const reached of files) {
      const text = readFileSync(join(root, reached), "utf8");
      for (const other of others) {
        if (names(other).some((name) => text.includes(name))) {
          fail(`the ${MODULES[own].key} entry's ${reached} names the ${other.key} module's files`);
        }
      }
    }
  }
}

async function bundleClassicScript(module, optimized) {
  step(`bundling the classic-script build of the ${module.key} module`);
  const dir = join(outDir, "iife");
  const result = await esbuild.build({
    ...common(),
    banner: {},
    entryPoints: [classicScriptEntry(module)],
    write: false,
    format: "iife",
    globalName: module.iifeInner,
    platform: "browser",
    plugins: [targetPlugin("iife")],
  });
  const wrapper = result.outputFiles[0]?.text;
  if (wrapper === undefined) {
    fail("esbuild wrote no classic-script bundle");
  }
  // wasm-bindgen's classic-script glue defines `wasm_bindgen` in the same function scope as the
  // wrapper, so each script adds exactly one global: IceRootSdk and IceRootSdkId.
  const glue = readFileSync(join(wasmDir, "iife", `${module.outName}.js`), "utf8");
  const script = [
    `/*! ${pkg.name} ${pkg.version} | ${pkg.license} | classic-script build (${module.key} module) */`,
    `var ${module.iifeGlobal} = (function () {`,
    glue,
    wrapper,
    `return ${module.iifeInner};`,
    "})();",
    "",
  ].join("\n");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${module.iifeName}.js`), script);
  // The glue fetches the module named after the script when init() gets no source.
  cpSync(optimized, join(dir, `${module.iifeName}_bg.wasm`));
}

// Each classic script holds one module's wrapper and glue: it names no global and no file of
// another module's script.
function checkClassicScriptIsolation() {
  const scripts = MODULES.map((module) => readFileSync(join(outDir, "iife", `${module.iifeName}.js`), "utf8"));
  MODULES.forEach((module, index) => {
    const text = (scripts[index] ?? "").replace(/^\/\*![^\n]*\n/, "");
    MODULES.forEach((other, otherIndex) => {
      if (otherIndex === index) {
        return;
      }
      if (new RegExp(`\\b${other.iifeGlobal}\\b`).test(text) || text.includes(`${other.iifeName}_bg.wasm`) || text.includes(`${other.outName}_bg.wasm`)) {
        fail(`the ${module.key} classic script names the ${other.key} module`);
      }
    });
  });
}

// The Tauri entry: the same interface, backed by the native plugin (tauri-plugin-iceroot). It loads
// no WebAssembly module and none of the glue, which the bundle is checked for.
async function bundleTauri() {
  step("bundling the Tauri entry");
  const dir = join(outDir, "tauri");
  await esbuild.build({
    ...common(),
    entryPoints: {
      index: join(root, "src", "tauri", variant === "release" ? "index.ts" : "testing.ts"),
      ...(isLegacy ? {} : { vote: join(root, "src", "tauri", "vote.ts"), keystore: join(root, "src", "tauri", "keystore.ts") }),
    },
    outdir: dir,
    format: "esm",
    platform: "neutral",
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    plugins: [
      {
        name: "iceroot-tauri",
        setup(build) {
          build.onResolve({ filter: /^#glue\// }, (args) => {
            throw new Error(`the Tauri entry imports the WebAssembly glue (${args.importer})`);
          });
        },
      },
    ],
  });
  for (const file of listFiles(dir)) {
    const text = readFileSync(join(dir, file), "utf8");
    if (text.includes("iceroot_sdk") || text.includes("wasm-bindgen") || text.includes("WebAssembly.")) {
      fail(`the Tauri entry's ${file} refers to the WebAssembly module`);
    }
  }
}

// The module as a classic script that defines one global, for the Manifest V3 sandbox page (whose
// connect-src 'none' blocks fetching it) and service worker: initSync(IceRootSdkWasmBytes).
function writeEmbeddedBytes(module, optimized) {
  step(`writing the embedded-bytes file of the ${module.key} module`);
  const bytes = readFileSync(optimized);
  const digest = sha256(bytes);
  const script = [
    `/*! ${pkg.name} ${pkg.version} | ${pkg.license} | WebAssembly module ${bytes.length} bytes, SHA-256 ${digest} */`,
    `var ${module.bytesGlobal} = (function (text) {`,
    "  var binary = atob(text);",
    "  var bytes = new Uint8Array(binary.length);",
    "  for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);",
    "  return bytes;",
    `})("${bytes.toString("base64")}");`,
    "",
  ].join("\n");
  const file = join(outDir, "iife", `${module.iifeName}-bytes.js`);
  writeFileSync(file, script);

  // The file must decode to exactly the module.
  const context = vm.createContext({ atob, Uint8Array });
  vm.runInContext(script, context);
  const decoded = Buffer.from(vm.runInContext(module.bytesGlobal, context));
  if (!decoded.equals(bytes)) {
    fail(`the embedded-bytes file of the ${module.key} module does not decode to the module`);
  }
}

function emitDeclarations() {
  step("emitting type declarations");
  const types = join(root, "build", "types");
  rmSync(types, { recursive: true, force: true });
  run(process.execPath, [join(repo, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], {
    cwd: root,
  });
  // Ship the declarations reachable from the entry points, and check that none of them refers to
  // the glue, whose types are internal.
  const reachable = new Set();
  const visit = (file) => {
    if (reachable.has(file)) {
      return;
    }
    reachable.add(file);
    const text = readFileSync(join(types, file), "utf8");
    if (text.includes("#glue") || text.includes("build/")) {
      fail(`the declaration ${file} refers to build internals`);
    }
    for (const match of text.matchAll(/(?:from|import\()\s*"(\.{1,2}\/[^"]+)\.js"/g)) {
      const specifier = match[1];
      if (specifier !== undefined) {
        visit(relative(types, join(types, dirname(file), `${specifier}.d.ts`)));
      }
    }
  };
  // The declarations are copied with the layout tsc wrote them in: the main package's start at the
  // root of dist/web; the legacy package's sources and the shared files they import keep their
  // places in the repository (legacy/src/..., src/...).
  for (const entry of isLegacy
    ? ["legacy/src/index.d.ts", "legacy/src/tauri/index.d.ts"]
    : ["index.d.ts", "vote.d.ts", "keystore.d.ts", "id.d.ts", "tauri/index.d.ts", "tauri/vote.d.ts", "tauri/keystore.d.ts"]) {
    visit(entry);
  }
  for (const file of reachable) {
    mkdirSync(dirname(join(outDir, "web", file)), { recursive: true });
    // TypeScript 7 keeps the entry's import of its build-time module for the validator's builders
    // (`#id-validator`) in the declaration; it names no type, and consumers cannot resolve it.
    const text = readFileSync(join(types, file), "utf8").replace(/^import "#id-validator";\n/m, "");
    writeFileSync(join(outDir, "web", file), text);
  }
  if (!isLegacy) {
    emitNodeDeclarations(types);
  }
}

// The declarations of the Node build of the ID entry: the web entry's, with the validator's
// builders of IdBuilder added by a module augmentation. The browser's declarations (dist/web) do not
// have them, as the browser's build does not. The package's `exports` points the `node` condition's
// types here.
function emitNodeDeclarations(types) {
  const source = readFileSync(join(types, "id-validator.d.ts"), "utf8");
  if (/#glue|build\//.test(source)) {
    fail("the declaration id-validator.d.ts refers to build internals");
  }
  const augmentation = source
    .replaceAll('"./id.js"', '"../web/id.js"')
    .replaceAll('"./id-activity.js"', '"../web/id-activity.js"');
  mkdirSync(join(outDir, "node"), { recursive: true });
  writeFileSync(join(outDir, "node", "id-validator.d.ts"), augmentation);
  writeFileSync(
    join(outDir, "node", "id.d.ts"),
    'export * from "../web/id.js";\n// The validator\'s builders, which the Node build has and the browser\'s does not.\nimport "./id-validator.js";\n',
  );
}

// What each package holds -------------------------------------------------------------------

// The main package holds no legacy file, no mention of the legacy package and no secp256k1, in any
// file or module; the legacy package names none of the main package's modules, scripts or globals.
// Nothing here reads input: the files of dist/ are read as the build wrote them.
function checkPackageContents() {
  step("checking what the package holds");
  const forbidden = isLegacy
    ? [
        /iceroot[_-]sdk[_-]id\b/,
        /\biceroot[_-]sdk(?:_bg\.wasm|\.js|-bytes)/,
        /\biceroot-sdk(?:_bg\.wasm|\.js|-bytes\.js)/,
        /\bIceRootSdk(?:Id)?(?:WasmBytes)?\b/,
        // An import of the main package by name; prose may point to it.
        /(?:from|import|require)\s*\(?\s*["']@iceroot-network\/sdk(?!-legacy)/,
      ]
    : [/secp256k1/i, /iceroot[_-]sdk[_-]legacy/, /sdk-legacy/, /\bIceRootSdkLegacy/];
  const other = isLegacy ? "the main package's" : "the legacy package's";
  for (const file of listFiles(outDir)) {
    if (!isLegacy && /legacy/i.test(file)) {
      fail(`the main package's ${file} is a legacy file`);
    }
    // The checksum file lists the file names, which the checks above cover.
    if (file === "SHA256SUMS") {
      continue;
    }
    const text = readFileSync(join(outDir, file)).toString("latin1");
    for (const pattern of forbidden) {
      if (pattern.test(text)) {
        fail(`${file} names or holds ${other} files or code (${pattern})`);
      }
    }
  }
}

// The module that was built reports the version of the package: VERSION is package.json's, and
// bindingsVersion() is the version of wasm/Cargo.toml compiled into the module, so a stale compile (a
// cached crate of another version) or a file left out of a bump cannot ship.
function checkBindingsVersion() {
  step("checking that the module and the package have one version");
  const entry = pathToFileURL(join(outDir, "node", "index.js")).href;
  const script = `const sdk = await import(${JSON.stringify(entry)}); console.log(JSON.stringify([sdk.VERSION, sdk.bindingsVersion()]));`;
  const [version, bindings] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }));
  if (version !== pkg.version || bindings !== pkg.version) {
    fail(`package.json is ${pkg.version}, VERSION is ${version} and bindingsVersion() is ${bindings}: remove wasm/target and build again`);
  }
}

// Checksums and packing ----------------------------------------------------------------------

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function listFiles(dir) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else {
        files.push(relative(dir, path));
      }
    }
  };
  walk(dir);
  return files;
}

function writeChecksums(dir, files, destination) {
  const lines = files
    .filter((file) => join(dir, file) !== destination)
    .map((file) => `${sha256(readFileSync(join(dir, file)))}  ${file.split("\\").join("/")}`);
  writeFileSync(destination, `${lines.join("\n")}\n`);
}

function pack() {
  step("packing the tarball");
  const packDir = join(root, "build", "pack");
  rmSync(packDir, { recursive: true, force: true });
  mkdirSync(packDir, { recursive: true });
  const result = JSON.parse(output("npm", ["pack", "--json", "--pack-destination", packDir], { cwd: root }));
  const tarball = result[0]?.filename;
  if (tarball === undefined) {
    fail("npm pack wrote no tarball");
  }
  // The release assets: the tarball, and the modules and their embedded-bytes files on their
  // own for hosts that serve them separately. Their checksums go next to them.
  for (const module of MODULES) {
    cpSync(join(outDir, "web", `${module.outName}_bg.wasm`), join(packDir, `${module.outName}_bg.wasm`));
    cpSync(join(outDir, "iife", `${module.iifeName}-bytes.js`), join(packDir, `${module.iifeName}-bytes.js`));
  }
  writeChecksums(packDir, listFiles(packDir), join(packDir, "SHA256SUMS"));
  step(`packed ${tarball}`);
  process.stdout.write(readFileSync(join(packDir, "SHA256SUMS"), "utf8"));
}

// Output -------------------------------------------------------------------------------------

function report(optimized) {
  const sizes = [...optimized].map(([key, file]) => `${key} ${statSync(file).size} bytes`);
  step(`done: ${relative(root, outDir)} (modules: ${sizes.join(", ")})`);
}

function step(message) {
  process.stdout.write(`build: ${message}\n`);
}

function run(command, args, extra = {}) {
  execFileSync(command, args, { stdio: "inherit", ...extra });
}

function output(command, args, extra = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...extra });
}

function fail(message) {
  process.stderr.write(`build: ${message}\n`);
  process.exit(1);
}

await main();
