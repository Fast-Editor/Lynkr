const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { describe, it, before, after } = require("node:test");

// The workspace module reads its root from config when it loads, so point
// WORKSPACE_ROOT at a scratch directory before requiring it.
const parent = fs.mkdtempSync(path.join(os.tmpdir(), "lynkr-ws-"));
const root = path.join(parent, "proj");
fs.mkdirSync(root);
const sibling = path.join(parent, "proj-secrets");
fs.mkdirSync(sibling);
fs.writeFileSync(path.join(sibling, "key.txt"), "secret");

let workspace;
let savedRoot;

describe("workspace boundary", () => {
  before(() => {
    savedRoot = process.env.WORKSPACE_ROOT;
    process.env.WORKSPACE_ROOT = root;
    delete require.cache[require.resolve("../src/config")];
    delete require.cache[require.resolve("../src/workspace")];
    workspace = require("../src/workspace");
  });

  after(() => {
    if (savedRoot === undefined) delete process.env.WORKSPACE_ROOT;
    else process.env.WORKSPACE_ROOT = savedRoot;
    delete require.cache[require.resolve("../src/config")];
    delete require.cache[require.resolve("../src/workspace")];
    fs.rmSync(parent, { recursive: true, force: true });
  });

  it("resolves paths inside the workspace", () => {
    assert.strictEqual(workspace.resolveWorkspacePath("src/a.js"), path.join(root, "src", "a.js"));
    assert.strictEqual(workspace.resolveWorkspacePath("."), root);
    assert.strictEqual(workspace.isExternalPath("src/a.js"), false);
  });

  it("rejects a sibling directory that shares the workspace name as a prefix", () => {
    assert.throws(
      () => workspace.resolveWorkspacePath("../proj-secrets/key.txt"),
      /outside workspace/,
    );
    assert.strictEqual(workspace.isExternalPath("../proj-secrets/key.txt"), true);
    assert.strictEqual(workspace.isExternalPath(path.join(sibling, "key.txt")), true);
  });

  it("rejects parent traversal", () => {
    assert.throws(() => workspace.resolveWorkspacePath("../x.txt"), /outside workspace/);
    assert.strictEqual(workspace.isExternalPath("../x.txt"), true);
  });

  it("does not read a sibling directory's file through readFile", async () => {
    await assert.rejects(workspace.readFile("../proj-secrets/key.txt"), /outside workspace/);
  });
});
