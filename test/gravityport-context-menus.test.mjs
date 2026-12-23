// GravityPort context menu builder (context-menus.ts) tests.
//
// The builder is pure logic; the real module is compiled with tsc into a temp
// directory and imported from there (gravityport-library-actions.test.mjs
// pattern) — nothing is hand-copied into this file.
import { execFileSync } from "node:child_process";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { appFragment } from "./helpers/app-fragment.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");

let selection, captureMenuTarget;
let buildContextMenu;
let buildGroupMenu;
let buildPinterestPinMenu;

before(async () => {
  const compileRoot = await mkdtemp(join(tmpdir(), "mosa-gp-cm-"));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(uiRoot, "src", "context-menus.ts"), join(uiRoot, "src", "operation-target.ts"),
    "--outDir", compileRoot,
    "--module", "esnext",
    "--target", "es2022",
    "--moduleResolution", "bundler",
    "--skipLibCheck",
  ], { stdio: "pipe" });
  selection = await import(join(compileRoot, "selection.js"));
  ({ captureMenuTarget } = await import(join(compileRoot, "operation-target.js")));
  ({ buildContextMenu, buildGroupMenu, buildPinterestPinMenu } = await import(join(compileRoot, "context-menus.js")));
  after(async () => {
    await rm(compileRoot, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const baseCtx = (overrides = {}) => ({
  target: "asset",
  inViewer: false,
  scope: "all",
  selectionCount: 1,
  selectionHasStacks: false,
  anyGrouped: false,
  favorite: false,
  insideStackId: null,
  cutActive: false,
  groups: [],
  pageTotal: 10,
  isMac: true,
  trashCount: 0,
  canCopyFiles: true,
  ...overrides,
});

const entryId = (entry) => {
  if (entry.kind === "separator") return "|";
  if (entry.kind === "heading") return `HEAD:${entry.label}`;
  return entry.id;
};
const idList = (entries) => entries.map(entryId);
const itemIds = (entries) => entries.filter(entry => entry.kind === "item").map(entry => entry.id);
const findItem = (entries, id) => entries.find(entry => entry.kind === "item" && entry.id === id);

function assertNoBadSeparators(entries, label) {
  const ids = idList(entries);
  assert.notEqual(ids[0], "|", `${label}: leading separator`);
  assert.notEqual(ids[ids.length - 1], "|", `${label}: trailing separator`);
  for (let index = 0; index < ids.length - 1; index += 1) {
    assert.ok(!(ids[index] === "|" && ids[index + 1] === "|"), `${label}: consecutive separators at ${index}`);
  }
}

// ---------------------------------------------------------------------------
// Asset menu
// ---------------------------------------------------------------------------

  it("export item: single keeps 导出…, multi-select hides it (task 359)", () => {
    const single = buildContextMenu(baseCtx({ selectionCount: 1 }));
    const renamed = findItem(single, "export");
    assert.ok(renamed, "single selection keeps the export item");
    assert.equal(renamed.label, "导出…");
    const multi = buildContextMenu(baseCtx({ selectionCount: 2 }));
    assert.ok(!itemIds(multi).includes("export"), "multi-selection hides the export item");
  });

describe("context-menus / asset menu", () => {
  it("App passes the viewer target to the menu and does not advertise cut for a stack cover", async () => {
    for (const active of ["所有素材", "回收站"]) {
      let menu;
      const open = appFragment("const openAssetMenu =", "const openStackMenu =", {
        cardsLiveNow: () => true, menuRequestRef: { current: 0 }, previewRef: { current: true },
        viewerKeyOf: shown => selection.keyOfCard(shown, false), viewerScope: key => key.startsWith("s:") ? { request: {} } : undefined,
        project: "default", currentMenuMoment: () => ({}), ...selection, captureMenuTarget,
        selectionRef: { current: { keys: ["a:loose", "s:stack"] } }, VERSION_CANVAS_ENTRY: false,
        assets: [{ id: "cover" }], active, scope: active === "回收站" ? "trash" : "all",
        stackId: "", cutIdsRef: { current: [] }, menuGroups: () => [], pageTotal: 2, isMacPlatform: () => false,
        navigation: null, desktopAPI: () => ({ writeClipboardFiles() {} }), learningLibraryMenuEntries: () => [],
        learningLibraryId: "", translateMenuEntries: entries => entries, buildContextMenu, setMenu: state => { menu = state; },
      }, "openAssetMenu");
      await open({ id: "cover", stack: { id: "stack" } }, 100, 100);
      // Alone, never the batch picked earlier; a stack cover is its stack.
      assert.deepEqual(menu.frozen.target.keys, ["s:stack"]);
      assert.equal(menu.frozen.target.assetId, "cover");
      assert.equal(menu.frozen.target.inViewer, true);
      assert.deepEqual(menu.frozen.target.scope, { request: {} });
      assert.ok(!findItem(menu.entries, "open-viewer"));
      if (active === "所有素材") {
        const cut = findItem(menu.entries, "cut");
        assert.equal(cut.disabled, true);
        assert.equal(cut.shortcut, undefined);
      }
    }
  });

  it("viewer copy and cut act only on the shown file, even after select-all", async () => {
    let shown = { id: "loose", image_path: "loose.png" };
    const cutIdsRef = { current: [] };
    const copied = [];
    const cutOriginRef = { current: null };
    const { copySelection, cutSelection } = appFragment("const copySelection =", "const copyFiles =", {
      ...selection, viewerKeyOf: shown => selection.keyOfCard(shown, false), galleryKeys: () => ["a:loose", "s:stack"], project: "default", stackId: "", cutOriginRef, preview: true, active: "所有素材", viewerShownAsset: () => shown, cutIdsRef,
      desktopAPI: () => ({ writeClipboardFiles() {} }),
      copyFiles: collect => { copied.push(collect(100)); },
      batchFilePaths: ids => ({ paths: ids.flatMap(id => id === "cover" ? ["cover.png", "member.png"] : [id + ".png"]) }),
      stackFilePaths: units => ({ paths: units.map(unit => unit.path) }),
      tr: text => text, notify() {},
    }, "({ copySelection, cutSelection })");
    copySelection();
    assert.deepEqual((await copied[0]).paths, ["loose.png"]);
    const onCut = appFragment("const onCut = (event: ClipboardEvent)", 'window.addEventListener("mousedown", onMouseDown)', {
      cutSelection, overlaysUp: false, cardDragRef: { current: null }, pinterestActive: false,
      canvasOpen: false, cardsLiveNow: () => true, isEditableTarget: () => false, active: "所有素材",
    }, "onCut");
    const cut = () => {
      const event = new Event("cut", { cancelable: true });
      onCut(event);
      return event.defaultPrevented;
    };
    assert.equal(cut(), true);
    assert.deepEqual(cutIdsRef.current, ["loose"]);
    assert.deepEqual(cutOriginRef.current, { project: "default", scope: undefined });
    shown = { id: "cover", image_path: "cover.png", stack: { id: "stack" } };
    copySelection();
    assert.deepEqual((await copied[1]).paths, ["cover.png"]);
    assert.equal(cut(), false);
    assert.deepEqual(cutIdsRef.current, []);
    shown = null;
    copySelection();
    assert.equal(copied.length, 2, "no fallback to the batch while the picture is loading");
    assert.equal(cut(), false);
  });

  it("the viewer omits only the open-viewer action in both the library and trash", () => {
    for (const scope of ["all", "trash"]) {
      const ctx = baseCtx({ scope, versionCanvas: true });
      const card = idList(buildContextMenu(ctx));
      const viewer = buildContextMenu({ ...ctx, inViewer: true });
      assert.ok(card.includes("open-viewer"));
      assert.deepEqual(idList(viewer), card.filter(id => id !== "open-viewer"));
      assertNoBadSeparators(viewer, scope);
    }
  });

  it("single asset: exact entry order and separator positions", () => {
    const entries = buildContextMenu(baseCtx());
    assert.deepEqual(idList(entries), [
      "open-viewer", "show-in-library", "reveal-in-folder",
      "|",
      "copy-image", "cut", "copy-prompt", "copy-path",
      "|",
      "toggle-favorite", "add-to-group", "remove-from-group",
      "|",
      "export",
      "|",
      "move-to-trash",
    ]);
    // 「在查看器中打开」 carries the Enter icon and 「移到回收站」 the danger
    // styling, same as the menu it replaces.
    const viewer = findItem(entries, "open-viewer");
    assert.equal(viewer.icon, "external");
    const trash = findItem(entries, "move-to-trash");
    assert.equal(trash.danger, true);
    assert.equal(findItem(entries, "toggle-favorite").label, "收藏");
  });

  it("single favorite asset: label flips to 取消收藏", () => {
    const entries = buildContextMenu(baseCtx({ favorite: true }));
    assert.equal(findItem(entries, "toggle-favorite").label, "取消收藏");
  });

  // 任务 389（中13 后半）：单选普通卡多一项「在访达中显示 / 在文件资源管理
  // 器中显示」，跟在「在素材库中显示」后面；多选、堆叠卡、回收站都没有。
  it("open-version-canvas: only with the canvas gate on, single asset, right after open-viewer", () => {
    assert.ok(!itemIds(buildContextMenu(baseCtx())).includes("open-version-canvas"), "gate off keeps the menu unchanged");
    const on = buildContextMenu(baseCtx({ versionCanvas: true }));
    const ids = itemIds(on);
    assert.deepEqual(ids.slice(0, 3), ["open-viewer", "open-version-canvas", "show-in-library"]);
    assert.equal(findItem(on, "open-version-canvas").label, "查看版本树");
    assert.ok(!itemIds(buildContextMenu(baseCtx({ versionCanvas: true, selectionCount: 2 }))).includes("open-version-canvas"), "multi-select has no viewer section");
  });

  it("reveal-in-folder: single asset gets it after show-in-library, per-platform labels", () => {
    const mac = buildContextMenu(baseCtx({ isMac: true }));
    const macItem = findItem(mac, "reveal-in-folder");
    assert.ok(macItem, "single asset menu carries reveal-in-folder");
    assert.equal(macItem.label, "在访达中显示");
    assert.equal(macItem.icon, "folder");
    const windows = buildContextMenu(baseCtx({ isMac: false }));
    assert.equal(findItem(windows, "reveal-in-folder").label, "在文件资源管理器中显示");
  });

  it("reveal-in-folder: absent on multi-select, stack cards and the trash view", () => {
    assert.ok(!itemIds(buildContextMenu(baseCtx({ selectionCount: 2 }))).includes("reveal-in-folder"),
      "multi-select has no reveal-in-folder");
    assert.ok(!itemIds(buildContextMenu(baseCtx({ target: "stack" }))).includes("reveal-in-folder"),
      "stack card menu has no reveal-in-folder");
    const trash = buildContextMenu(baseCtx({ scope: "trash" }));
    assert.ok(!itemIds(trash).includes("reveal-in-folder"), "trash menu keeps its own entries (task 142)");
    assert.deepEqual(itemIds(trash), ["open-viewer", "copy-path", "restore-selection", "permanent-delete"]);
  });

  it("multi-select: heading first, no open section, copy section copies files and paths", () => {
    const entries = buildContextMenu(baseCtx({ selectionCount: 3 }));
    const ids = idList(entries);
    assert.equal(ids[0], "HEAD:已选择 {count} 项", "heading with {count} placeholder comes first");
    assert.equal(ids[1], "|", "one separator after the heading");
    assert.ok(!ids.includes("open-viewer"), "multi-select has no viewer section");
    assert.deepEqual(ids.slice(2, 6), ["copy-image", "cut", "copy-path", "|"],
      "multi-select copy section: 复制文件, 剪切, 复制路径 (no 复制提示词)");
    assert.ok(ids.includes("HEAD:已选择 {count} 项"));
  });

  it("multi-select with stacks keeps 复制文件 and 复制路径 (stacks expand to members)", () => {
    const entries = buildContextMenu(baseCtx({ selectionCount: 2, selectionHasStacks: true }));
    assert.notEqual(findItem(entries, "copy-image").disabled, true);
    assert.notEqual(findItem(entries, "copy-path").disabled, true);
  });

  it("without a file clipboard (browser) multi-select hides 复制文件 but keeps 复制路径", () => {
    const entries = buildContextMenu(baseCtx({ selectionCount: 3, canCopyFiles: false }));
    assert.ok(!itemIds(entries).includes("copy-image"));
    assert.ok(itemIds(entries).includes("copy-path"));
    const single = buildContextMenu(baseCtx({ selectionCount: 1, canCopyFiles: false }));
    assert.ok(itemIds(single).includes("copy-image"), "single 复制图片 copies pixels in a plain browser and needs no file clipboard");
    assert.equal(findItem(single, "copy-image").label, "复制图片", "no file clipboard: the single item still copies the picture");
    const desktopSingle = buildContextMenu(baseCtx({ selectionCount: 1, canCopyFiles: true }));
    assert.equal(findItem(desktopSingle, "copy-image").label, "复制文件", "with a file clipboard the single item copies the file");
    const desktopMulti = buildContextMenu(baseCtx({ selectionCount: 3, canCopyFiles: true }));
    assert.equal(findItem(desktopMulti, "copy-image").label, "复制文件");
  });

  it("single-select: no heading", () => {
    const entries = buildContextMenu(baseCtx({ selectionCount: 1 }));
    assert.equal(entries.filter(entry => entry.kind === "heading").length, 0);
  });

  it("inside a stack: 移出堆叠 present (single and multi), no 堆叠所选", () => {
    for (const selectionCount of [1, 3]) {
      const entries = buildContextMenu(baseCtx({ insideStackId: "stack-1", selectionCount }));
      assert.ok(itemIds(entries).includes("remove-from-stack"), `count=${selectionCount}`);
      assert.ok(!itemIds(entries).includes("stack-selected"), `count=${selectionCount}`);
    }
  });

  it("root gallery multi-select without stacks: 堆叠所选 present, no 移出堆叠", () => {
    const entries = buildContextMenu(baseCtx({ selectionCount: 2 }));
    assert.ok(itemIds(entries).includes("stack-selected"));
    assert.ok(!itemIds(entries).includes("remove-from-stack"));
  });

  it("selection containing stacks: no stack actions and no export section", () => {
    const entries = buildContextMenu(baseCtx({ selectionCount: 2, selectionHasStacks: true }));
    assert.ok(!itemIds(entries).includes("stack-selected"));
    assert.ok(!itemIds(entries).includes("remove-from-stack"));
    assert.ok(!itemIds(entries).includes("export"));
    // Stack cards cannot be cut (old grammar): the multi-select cut greys out.
    assert.equal(findItem(entries, "cut").disabled, true);
    const plain = buildContextMenu(baseCtx({ selectionCount: 2 }));
    assert.notEqual(findItem(plain, "cut").disabled, true);
  });

  it("移出分组 greys out without grouped assets and enables with one", () => {
    const disabled = findItem(buildContextMenu(baseCtx({ anyGrouped: false })), "remove-from-group");
    assert.equal(disabled.disabled, true);
    const enabled = findItem(buildContextMenu(baseCtx({ anyGrouped: true })), "remove-from-group");
    assert.notEqual(enabled.disabled, true);
  });

  it("移到分组 submenu: 用所选素材新建分组 first, then every group; no groups → only the create entry", () => {
    const withGroups = findItem(buildContextMenu(baseCtx({
      groups: [{ name: "Group A", color: "#ff0000" }, { name: "Group B" }],
    })), "add-to-group");
    assert.ok(withGroups.submenu, "add-to-group carries a submenu");
    const submenuIds = idList(withGroups.submenu);
    assert.deepEqual(submenuIds, ["add-to-group:create", "|", "add-to-group:Group A", "add-to-group:Group B"]);
    assert.equal(withGroups.submenu[0].label, "用所选素材新建分组…");
    assert.equal(withGroups.submenu[2].label, "Group A");
    assert.equal(withGroups.submenu[2].color, "#ff0000", "group entries carry the color for the dot");
    assert.equal(withGroups.submenu[3].color, undefined, "uncolored groups leave the color empty (UI picks the fallback)");

    const withoutGroups = findItem(buildContextMenu(baseCtx()), "add-to-group");
    assert.deepEqual(idList(withoutGroups.submenu), ["add-to-group:create"]);
    assert.equal(withoutGroups.submenu[0].label, "用所选素材新建分组…");
  });

  it("file, cut, paste and trash shortcuts follow the platform and target", () => {
    for (const [isMac, prefix] of [[true, "⌘"], [false, "Ctrl+"]]) {
      const menu = overrides => buildContextMenu(baseCtx({ isMac, ...overrides }));
      for (const selectionCount of [1, 3]) {
        const assets = menu({ selectionCount });
        assert.equal(findItem(assets, "copy-image").shortcut, prefix + "C");
        assert.equal(findItem(assets, "cut").shortcut, prefix + "X");
        assert.equal(findItem(assets, "move-to-trash").shortcut, "Delete");
      }
      const stack = menu({ target: "stack", cutActive: true });
      assert.equal(findItem(stack, "stack-copy-images").shortcut, prefix + "C");
      assert.equal(findItem(stack, "stack-move-to-trash").shortcut, "Delete");
      assert.equal(findItem(stack, "paste-into-stack").shortcut, undefined);
      assert.equal(findItem(menu({ canCopyFiles: false }), "copy-image").shortcut, undefined);
      for (const target of ["gallery-blank", "stack-blank"]) {
        const blank = { target, clipboardImportable: true };
        assert.equal(findItem(menu(blank), "paste-import").shortcut, prefix + "V");
        assert.equal(findItem(menu({ ...blank, cutActive: true }), "paste").shortcut, prefix + "V");
      }
    }
  });

  it("select-all shortcut follows the platform and greys out on an empty page", () => {
    const mac = findItem(buildContextMenu(baseCtx({ target: "gallery-blank", isMac: true })), "select-all");
    assert.equal(mac.shortcut, "⌘A");
    const windows = findItem(buildContextMenu(baseCtx({ target: "gallery-blank", isMac: false })), "select-all");
    assert.equal(windows.shortcut, "Ctrl+A");
    const empty = findItem(buildContextMenu(baseCtx({ target: "gallery-blank", pageTotal: 0 })), "select-all");
    assert.equal(empty.disabled, true);
  });
});

// ---------------------------------------------------------------------------
// Stack card menu
// ---------------------------------------------------------------------------

describe("context-menus / stack card menu", () => {
  const entries = (overrides = {}) => buildContextMenu(baseCtx({ target: "stack", ...overrides }));

  it("exact entry order: 打开堆叠, 分组, 管理, 回收站", () => {
    assert.deepEqual(idList(entries()), [
      "open-stack",
      "|",
      "stack-copy-images", "stack-copy-paths",
      "|",
      "stack-add-to-group", "stack-remove-from-group",
      "|",
      "rename-stack", "dissolve-stack",
      "|",
      "stack-move-to-trash",
    ]);
    assert.equal(findItem(entries(), "stack-move-to-trash").danger, true);
  });

  it("cut active: 粘贴到此堆叠 is its own first section", () => {
    const ids = idList(entries({ cutActive: true }));
    assert.equal(ids[0], "paste-into-stack");
    assert.equal(ids[1], "|");
  });

  it("without a file clipboard: 复制全部文件 absent, 复制全部路径 stays", () => {
    const ids = itemIds(entries({ canCopyFiles: false }));
    assert.ok(!ids.includes("stack-copy-images"));
    assert.ok(ids.includes("stack-copy-paths"));
  });

  it("no cut content: 粘贴到此堆叠 absent", () => {
    assert.ok(!itemIds(entries()).includes("paste-into-stack"));
  });

  it("stack group submenu mirrors the asset one", () => {
    const addGroup = findItem(entries({ groups: [{ name: "G1" }] }), "stack-add-to-group");
    assert.deepEqual(idList(addGroup.submenu), ["stack-add-to-group:create", "|", "stack-add-to-group:G1"]);
    assert.equal(addGroup.submenu[0].label, "用所选素材新建分组…");
  });
});

// ---------------------------------------------------------------------------
// Blank-area menus
// ---------------------------------------------------------------------------

describe("context-menus / stack blank menu", () => {
  const entries = (overrides = {}) => buildContextMenu(baseCtx({ target: "stack-blank", insideStackId: "stack-1", ...overrides }));

  it("exact entry order: 返回素材库, 堆叠管理, 全选/刷新", () => {
    assert.deepEqual(idList(entries()), [
      "back-to-library",
      "|",
      "rename-stack", "dissolve-stack",
      "|",
      "select-all", "refresh",
    ]);
  });

  it("cut active: 粘贴 appears after 返回素材库; absent without cut content", () => {
    assert.deepEqual(idList(entries({ cutActive: true })).slice(0, 3), ["back-to-library", "|", "paste"]);
    assert.ok(!itemIds(entries()).includes("paste"));
  });

  it("全选 greys out on an empty stack", () => {
    assert.equal(findItem(entries({ pageTotal: 0 }), "select-all").disabled, true);
    assert.notEqual(findItem(entries({ pageTotal: 3 }), "select-all").disabled, true);
  });
});

describe("context-menus / gallery blank menu", () => {
  const entries = (overrides = {}) => buildContextMenu(baseCtx({ target: "gallery-blank", ...overrides }));

  it("exact entry order: 新建分组 with optional 粘贴, then 全选/刷新素材库", () => {
    assert.deepEqual(idList(entries()), [
      "create-group",
      "|",
      "select-all", "refresh-library",
    ]);
    assert.deepEqual(idList(entries({ cutActive: true })), [
      "paste", "create-group",
      "|",
      "select-all", "refresh-library",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Trash scope: the dedicated trash menu (task 142)
// ---------------------------------------------------------------------------

describe("context-menus / trash scope", () => {
  const trashCtx = (overrides = {}) => baseCtx({ scope: "trash", trashCount: 3, ...overrides });

  it("single asset: exact entry order and separator positions", () => {
    const entries = buildContextMenu(trashCtx());
    assert.deepEqual(idList(entries), [
      "open-viewer", "copy-path",
      "|",
      "restore-selection",
      "|",
      "permanent-delete",
    ]);
    assert.equal(findItem(entries, "open-viewer").icon, "external");
    const restore = findItem(entries, "restore-selection");
    assert.equal(restore.label, "恢复");
    const permanent = findItem(entries, "permanent-delete");
    assert.equal(permanent.label, "永久删除");
    assert.equal(permanent.danger, true);
  });

  it("multi-select: heading with {count}, no 在查看器中打开, counted labels", () => {
    const entries = buildContextMenu(trashCtx({ selectionCount: 2 }));
    const ids = idList(entries);
    assert.equal(ids[0], "HEAD:已选择 {count} 项", "heading comes first");
    assert.equal(ids[1], "|", "one separator after the heading");
    assert.ok(!ids.includes("open-viewer"), "multi-select has no viewer entry");
    assert.equal(findItem(entries, "restore-selection").label, "恢复 {count} 个素材");
    assert.equal(findItem(entries, "permanent-delete").label, "永久删除 {count} 个素材");
    assert.ok(itemIds(entries).includes("copy-path"), "复制路径 copies every selected path");
  });

  it("blank area: 全选 + 清空回收站, greying out on an empty trash", () => {
    const entries = buildContextMenu(trashCtx({ target: "gallery-blank" }));
    assert.deepEqual(idList(entries), ["select-all", "|", "empty-trash"]);
    const emptyTrashItem = findItem(entries, "empty-trash");
    assert.equal(emptyTrashItem.danger, true);
    assert.notEqual(emptyTrashItem.disabled, true, "enabled while the trash holds assets");
    const empty = buildContextMenu(trashCtx({ target: "gallery-blank", trashCount: 0 }));
    assert.equal(findItem(empty, "empty-trash").disabled, true, "trashCount 0 greys out 清空回收站");
  });

  it("stack card and stack blank surfaces return no entries", () => {
    assert.deepEqual(buildContextMenu(trashCtx({ target: "stack" })), []);
    assert.deepEqual(buildContextMenu(trashCtx({ target: "stack-blank", insideStackId: "s" })), []);
  });

  it("gallery actions never appear in the trash menu", () => {
    for (const selectionCount of [1, 3]) {
      const ids = itemIds(buildContextMenu(trashCtx({ selectionCount })));
      for (const banned of ["cut", "toggle-favorite", "add-to-group", "export", "move-to-trash", "restore", "show-in-library", "copy-image", "copy-prompt"]) {
        assert.ok(!ids.includes(banned), `count=${selectionCount} leaked ${banned}`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Separator hygiene across every scenario
// ---------------------------------------------------------------------------

describe("context-menus / separator hygiene", () => {
  const scenarios = [
    { label: "asset single", ctx: { target: "asset", selectionCount: 1 } },
    { label: "asset single in stack", ctx: { target: "asset", selectionCount: 1, insideStackId: "s" } },
    { label: "asset multi", ctx: { target: "asset", selectionCount: 4 } },
    { label: "asset multi with groups", ctx: { target: "asset", selectionCount: 4, cutActive: true, groups: [{ name: "G" }], anyGrouped: true } },
    { label: "asset multi with stacks", ctx: { target: "asset", selectionCount: 4, selectionHasStacks: true } },
    { label: "stack card", ctx: { target: "stack" } },
    { label: "stack card with cut", ctx: { target: "stack", cutActive: true } },
    { label: "stack blank", ctx: { target: "stack-blank", insideStackId: "s" } },
    { label: "stack blank with cut", ctx: { target: "stack-blank", insideStackId: "s", cutActive: true, pageTotal: 0 } },
    { label: "gallery blank", ctx: { target: "gallery-blank" } },
    { label: "gallery blank with cut", ctx: { target: "gallery-blank", cutActive: true } },
    { label: "trash asset", ctx: { target: "asset", scope: "trash" } },
  ];

  for (const scenario of scenarios) {
    it(`no leading/trailing/consecutive separators: ${scenario.label}`, () => {
      assertNoBadSeparators(buildContextMenu(baseCtx(scenario.ctx)), scenario.label);
    });
  }
});

describe("buildGroupMenu (sidebar 我的分组)", () => {
  const groupCtx = (overrides = {}) => ({ index: 1, groupCount: 3, exporting: false, ...overrides });
  const itemIds = (entries) => entries.filter((e) => e.kind === "item").map((e) => e.id);

  it("has no heading, starts with rename and puts delete last as danger", () => {
    const entries = buildGroupMenu(groupCtx());
    assert.ok(entries.every((e) => e.kind !== "heading"));
    assert.equal(entries[0].id, "group-rename");
    assert.deepEqual(itemIds(entries), [
      "group-rename", "group-move-up", "group-move-down", "group-color",
      "group-stats", "group-export", "group-merge", "group-delete",
    ]);
    const last = entries.at(-1);
    assert.equal(last.id, "group-delete");
    assert.equal(last.danger, true);
    assert.ok(entries.every((e, i) => e.kind !== "separator" || (entries[i - 1]?.kind === "item" && entries[i + 1]?.kind === "item")));
  });

  it("offers the six group colors as a submenu with color dots", () => {
    const color = buildGroupMenu(groupCtx()).find((e) => e.id === "group-color");
    assert.equal(color.submenu.length, 6);
    assert.ok(color.submenu.every((e) => e.id === `group-color:${e.color}` && /^#[0-9A-F]{6}$/.test(e.color)));
  });

  it("disables moves at the ends, hides merge for a lone group, disables export while exporting", () => {
    const first = buildGroupMenu(groupCtx({ index: 0 }));
    assert.equal(first.find((e) => e.id === "group-move-up").disabled, true);
    assert.equal(first.find((e) => e.id === "group-move-down").disabled, false);
    const lastGroup = buildGroupMenu(groupCtx({ index: 2 }));
    assert.equal(lastGroup.find((e) => e.id === "group-move-down").disabled, true);
    const lone = buildGroupMenu(groupCtx({ index: 0, groupCount: 1, exporting: true }));
    assert.ok(!itemIds(lone).includes("group-merge"));
    assert.equal(lone.find((e) => e.id === "group-export").disabled, true);
  });
});

// ---------------------------------------------------------------------------
// 任务 359 返工 1（MENU-03b）：分组名是用户起的名字，条目必须带 raw: true，
// translateMenuEntries 原样保留（不翻译、不填 {count}）。
// ---------------------------------------------------------------------------

describe("context-menus / raw group-name entries", () => {
  it("group entries carry raw: true and keep the user's name verbatim (收藏, {count} 组)", () => {
    const submenu = findItem(buildContextMenu(baseCtx({
      groups: [{ name: "收藏", color: "#ff0000" }, { name: "{count} 组" }],
    })), "add-to-group").submenu;

    const favorite = findItem(submenu, "add-to-group:收藏");
    assert.equal(favorite.raw, true, "「收藏」 is a user-chosen name, not a translation key");
    assert.equal(favorite.label, "收藏", "label kept verbatim (would otherwise render Favorites)");
    assert.equal(favorite.color, "#ff0000", "the color dot still rides along");

    const countish = findItem(submenu, "add-to-group:{count} 组");
    assert.equal(countish.raw, true, "「{count} 组」 must not get its placeholder filled");
    assert.equal(countish.label, "{count} 组", "placeholder kept verbatim");

    assert.notEqual(findItem(submenu, "add-to-group:create").raw, true, "fixed labels stay translatable");
  });

  it("the stack card 移到分组 submenu mirrors the same raw flag", () => {
    const submenu = findItem(buildContextMenu(baseCtx({
      target: "stack",
      groups: [{ name: "收藏" }],
    })), "stack-add-to-group").submenu;
    assert.equal(findItem(submenu, "stack-add-to-group:收藏").raw, true);
    assert.equal(findItem(submenu, "stack-add-to-group:收藏").label, "收藏");
  });
});

describe("context-menus / Pinterest Pin", () => {
  const ids = (entries) => entries.map(entryId).join(" ");

  it("a Pin card opens, links and copies the Pin link; the source page only when the Pin has one", () => {
    assert.equal(ids(buildPinterestPinMenu({ inViewer: false, hasLink: true })),
      "pinterest-open-viewer pinterest-open-pin pinterest-open-link | pinterest-copy-pin-link");
    assert.equal(ids(buildPinterestPinMenu({ inViewer: false, hasLink: false })),
      "pinterest-open-viewer pinterest-open-pin | pinterest-copy-pin-link");
  });

  it("inside the viewer there is no 在查看器中打开", () => {
    assert.equal(ids(buildPinterestPinMenu({ inViewer: true, hasLink: true })),
      "pinterest-open-pin pinterest-open-link | pinterest-copy-pin-link");
  });

  it("复制图片 leads the copy section when the Pin is an image and the desktop bridge can copy it", () => {
    assert.equal(ids(buildPinterestPinMenu({ inViewer: false, hasLink: false, canCopyImage: true })),
      "pinterest-open-viewer pinterest-open-pin | pinterest-copy-image pinterest-copy-pin-link");
    assert.equal(ids(buildPinterestPinMenu({ inViewer: true, hasLink: true, canCopyImage: true })),
      "pinterest-open-pin pinterest-open-link | pinterest-copy-image pinterest-copy-pin-link");
  });

  it("never offers to store Pinterest content (API terms: hand it to the account owner, store nothing)", () => {
    for (const inViewer of [false, true]) {
      for (const hasLink of [false, true]) {
        for (const canCopyImage of [false, true]) {
          const entries = buildPinterestPinMenu({ inViewer, hasLink, canCopyImage });
          const labels = entries.filter((entry) => entry.kind === "item").map((entry) => entry.label).join(" ");
          assert.doesNotMatch(labels, /复制文件|保存|下载|导出|分组|收藏|学习库|堆叠/);
          assert.ok(entries.every((entry) => entry.kind !== "item" || !entry.danger));
        }
      }
    }
  });
});
