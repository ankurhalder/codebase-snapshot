import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import {
  buildImportResolver,
  resolveSpecifier,
  resolveSpecifierDetailed,
  tsconfigPathsFor,
  workspaceResolutionFor,
} from "../dist/index.js";
import { makeTempDir } from "./helpers/temp.js";

function write(root, relative, text) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function resolverFor(root, files) {
  const workspace = workspaceResolutionFor(root, files);
  return {
    workspace,
    resolver: buildImportResolver(
      files.map((relativePath) => ({ relativePath })),
      { workspace, tsconfig: tsconfigPathsFor(root) }
    ),
  };
}

test("jsconfig paths without baseUrl resolve relative to their config directory", (t) => {
  const root = makeTempDir(t, "workspace-jsconfig-");
  write(root, "package.json", JSON.stringify({ name: "jsconfig-fixture", private: true }));
  write(root, "jsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
  write(root, "src/util.ts", "export const util = 1;\n");
  write(root, "src/app.ts", 'import { util } from "@/util";\nexport const app = util;\n');
  write(root, "apps/web/tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "~/*": ["./src/*"] } } }));
  write(root, "apps/web/src/thing.ts", "export const thing = 2;\n");
  write(root, "apps/web/src/page.ts", 'import { thing } from "~/thing";\nexport const page = thing;\n');
  const files = ["src/util.ts", "src/app.ts", "apps/web/src/thing.ts", "apps/web/src/page.ts"];
  const { resolver, workspace } = resolverFor(root, files);
  assert.equal(workspace.configs.length, 2, "root and nested config are both discovered");
  assert.equal(resolveSpecifier("src/app.ts", "@/util", resolver), "src/util.ts");
  assert.equal(resolveSpecifier("apps/web/src/page.ts", "~/thing", resolver), "apps/web/src/thing.ts");
});

test("workspace package exports resolve to source files", (t) => {
  const root = makeTempDir(t, "workspace-packages-");
  write(root, "package.json", JSON.stringify({ name: "root", private: true, workspaces: ["packages/*", "apps/*"] }));
  write(root, "packages/core/package.json", JSON.stringify({
    name: "@acme/core",
    exports: { ".": "./src/index.ts", "./button": { types: "./dist/button.d.ts", import: "./dist/button.js" } },
  }));
  write(root, "packages/core/src/index.ts", "export const core = 1;\n");
  write(root, "packages/core/src/button.ts", "export const button = 2;\n");
  write(root, "apps/web/package.json", JSON.stringify({ name: "@acme/web", private: true }));
  write(root, "apps/web/src/app.ts", 'import { button } from "@acme/core/button";\nexport const app = button;\n');
  const files = [
    "packages/core/src/index.ts",
    "packages/core/src/button.ts",
    "apps/web/src/app.ts",
  ];
  const { resolver } = resolverFor(root, files);
  assert.equal(resolveSpecifier("apps/web/src/app.ts", "@acme/core", resolver), "packages/core/src/index.ts");
  assert.equal(resolveSpecifier("apps/web/src/app.ts", "@acme/core/button", resolver), "packages/core/src/button.ts");
});

test("pnpm-workspace.yaml, package imports, and extends arrays are honoured", (t) => {
  const root = makeTempDir(t, "workspace-pnpm-");
  write(root, "package.json", JSON.stringify({
    name: "root",
    private: true,
    imports: { "#utils/*": "./src/utils/*" },
  }));
  write(root, "pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
  write(root, "packages/ui/package.json", JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
  write(root, "packages/ui/src/index.ts", "export const ui = 3;\n");
  write(root, "tsconfig.base.json", JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
  write(root, "tsconfig.json", JSON.stringify({ extends: ["./tsconfig.base.json"] }));
  write(root, "src/util.ts", "export const util = 4;\n");
  write(root, "src/app.ts", 'import { util } from "@/util";\nimport { ui } from "@acme/ui";\nexport const app = util + ui;\n');
  const files = ["packages/ui/src/index.ts", "src/util.ts", "src/app.ts"];
  const { resolver } = resolverFor(root, files);
  assert.equal(resolveSpecifier("src/app.ts", "@/util", resolver), "src/util.ts");
  assert.equal(resolveSpecifier("src/app.ts", "@acme/ui", resolver), "packages/ui/src/index.ts");
  write(root, "src/deep.ts", 'import { util } from "#utils/../util";\nexport const deep = util;\n');
  const files2 = [...files, "src/deep.ts"];
  const { resolver: resolver2 } = resolverFor(root, files2);
  assert.equal(resolveSpecifier("src/deep.ts", "#utils/../util", resolver2), "src/util.ts");
});

test("resolution provenance names the edge instead of guessing", (t) => {
  const root = makeTempDir(t, "workspace-provenance-");
  write(root, "package.json", JSON.stringify({ name: "root", private: true }));
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
  write(root, "src/util.ts", "export const util = 1;\n");
  write(root, "src/app.ts", 'import { util } from "@/util";\nexport const app = util;\n');
  const { resolver } = resolverFor(root, ["src/util.ts", "src/app.ts"]);
  assert.deepEqual(resolveSpecifierDetailed("src/app.ts", "@/util", resolver), {
    target: "src/util.ts",
    provenance: "tsconfig-alias",
  });
  assert.equal(resolveSpecifier("src/app.ts", "./util.js", resolver), "src/util.ts");
});

test("root package exports map dist outputs cleanly without a leading slash", (t) => {
  const root = makeTempDir(t, "workspace-root-export-");
  write(
    root,
    "package.json",
    JSON.stringify({
      name: "@acme/mono",
      exports: { ".": "./dist/index.js", "./util": "./dist/util.js" },
    })
  );
  write(root, "src/index.ts", "export const rootValue = 1;\n");
  write(root, "src/util.ts", "export const helper = 2;\n");
  write(root, "src/app.ts", 'import { helper } from "@acme/mono/util";\nexport const app = helper;\n');
  const { resolver } = resolverFor(root, ["src/index.ts", "src/util.ts", "src/app.ts"]);
  assert.equal(resolveSpecifier("src/app.ts", "@acme/mono/util", resolver), "src/util.ts");
});

test("workspace package exports map dist JS outputs to tsx components", (t) => {
  const root = makeTempDir(t, "workspace-tsx-export-");
  write(root, "package.json", JSON.stringify({ name: "root", private: true, workspaces: ["packages/*", "apps/*"] }));
  write(root, "packages/ui/package.json", JSON.stringify({
    name: "@acme/ui",
    exports: { "./Button": "./dist/Button.js" },
  }));
  write(root, "packages/ui/src/Button.tsx", "export function Button() { return null; }\n");
  write(root, "apps/web/package.json", JSON.stringify({ name: "@acme/web", private: true }));
  write(root, "apps/web/src/Page.tsx", 'import { Button } from "@acme/ui/Button";\nexport const Page = Button;\n');
  const { resolver } = resolverFor(root, ["packages/ui/src/Button.tsx", "apps/web/src/Page.tsx"]);
  assert.equal(resolveSpecifier("apps/web/src/Page.tsx", "@acme/ui/Button", resolver), "packages/ui/src/Button.tsx");
});


test("tsconfig paths inherited through extends resolve from the base config", (t) => {
  const root = makeTempDir(t, "workspace-paths-base-");
  write(root, "package.json", JSON.stringify({ name: "root", private: true }));
  write(root, "tsconfig.base.json", JSON.stringify({ compilerOptions: { paths: { "@shared/*": ["./packages/shared/src/*"] } } }));
  write(root, "apps/web/tsconfig.json", JSON.stringify({ extends: "../../tsconfig.base.json" }));
  write(root, "packages/shared/src/a.ts", "export const shared = 1;\n");
  write(root, "apps/web/src/app.ts", 'import { shared } from "@shared/a";\nexport const app = shared;\n');
  const files = ["packages/shared/src/a.ts", "apps/web/src/app.ts"];
  const { resolver } = resolverFor(root, files);
  assert.equal(resolveSpecifier("apps/web/src/app.ts", "@shared/a", resolver), "packages/shared/src/a.ts");
});

test("a package's custom outDir maps to its rootDir", (t) => {
  const root = makeTempDir(t, "workspace-custom-out-");
  write(root, "package.json", JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }));
  write(root, "packages/core/package.json", JSON.stringify({
    name: "@acme/core",
    exports: { ".": "./esm/index.js" },
  }));
  write(root, "packages/core/tsconfig.json", JSON.stringify({ compilerOptions: { rootDir: "src", outDir: "esm" } }));
  write(root, "packages/core/src/index.ts", "export const core = 1;\n");
  write(root, "apps/web/package.json", JSON.stringify({ name: "@acme/web", private: true }));
  write(root, "apps/web/src/app.ts", 'import { core } from "@acme/core";\nexport const app = core;\n');
  const files = ["packages/core/src/index.ts", "apps/web/src/app.ts"];
  const { resolver } = resolverFor(root, files);
  assert.equal(resolveSpecifier("apps/web/src/app.ts", "@acme/core", resolver), "packages/core/src/index.ts");
});

test("a declaration-only export under a custom outDir maps back to its rootDir", (t) => {
  const root = makeTempDir(t, "workspace-custom-out-types-");
  write(root, "package.json", JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }));
  write(root, "packages/core/package.json", JSON.stringify({
    name: "@acme/core",
    exports: { ".": { types: "./compiled/index.d.ts" } },
  }));
  write(root, "packages/core/tsconfig.json", JSON.stringify({ compilerOptions: { rootDir: "src", outDir: "compiled" } }));
  write(root, "packages/core/src/index.ts", "export const core = 1;\n");
  write(root, "apps/web/package.json", JSON.stringify({ name: "@acme/web", private: true }));
  write(root, "apps/web/src/app.ts", 'import { core } from "@acme/core";\nexport const app = core;\n');
  const files = ["packages/core/src/index.ts", "apps/web/src/app.ts"];
  const { resolver } = resolverFor(root, files);
  assert.equal(resolveSpecifier("apps/web/src/app.ts", "@acme/core", resolver), "packages/core/src/index.ts");
});
