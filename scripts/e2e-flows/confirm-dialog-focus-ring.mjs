// GravityPort React UI flow: the move-to-Trash confirmation that Delete opens
// puts the focus on its main button without drawing a focus ring, the way a
// native Mac dialog does (the filled main button already says which action
// Enter takes). The ring comes as soon as the keyboard is used to move around
// the dialog, so the dialog stays usable from the keyboard alone. Runs in the
// real desktop shell with trusted key events: whether :focus-visible matches
// depends on how the focus was set and which input came last, which a
// synthetic event does not tell.
import { clickCenter, waitFor as waitForCdp } from "./_cdp.mjs";
import { runDesktopShell } from "./_animated-desktop.mjs";

export const name = "confirm-dialog-focus-ring";
export const description = "real desktop input: Delete opens the move-to-Trash confirmation with the focus on 移到回收站 and no :focus-visible ring -> Tab moves the focus and the ring shows -> the focus-visible style itself is unchanged (an outline)";

const FIRST_NAME = "焦点框甲.png";
const SECOND_NAME = "焦点框乙.png";

export async function run(ctx) {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    throw new Error(`confirm-dialog-focus-ring drives the real desktop shell (darwin/win32), not ${process.platform}`);
  }
  await ctx.prepare();
  const server = await ctx.startServer();
  const ids = [];
  try {
    for (const [file, color] of [[FIRST_NAME, [196, 62, 62]], [SECOND_NAME, [62, 62, 196]]]) {
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(file, color), prompt: `focus ring ${file}`,
      });
      ids.push(created.asset.id);
    }
  } finally {
    // The desktop shell opens the same library directory: one writer at a time.
    await server.stop();
  }

  return runDesktopShell(ctx, async ({ evaluate, waitForValue, cdp }) => {
    const key = async (keyName, code, windowsVirtualKeyCode, extra = {}) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: keyName, code, windowsVirtualKeyCode, ...extra });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode });
    };
    const pressDelete = () => key("Delete", "Delete", 46);
    const pressTab = () => key("Tab", "Tab", 9);
    const dialogButtons = `Array.from(document.querySelectorAll('[role="alertdialog"] button, [role="alertdialog"] input'))`;
    const focusState = () => evaluate(`(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const style = getComputedStyle(el);
      return {
        label: (el.textContent || el.getAttribute('aria-label') || el.type || '').trim(),
        tag: el.tagName,
        focus: el.matches(':focus'),
        focusVisible: el.matches(':focus-visible'),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        pageFocused: document.hasFocus(),
      };
    })()`);
    await waitForValue(`${JSON.stringify(ids)}.every((id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]'))`, "the two seeded cards");

    // A card holds the keyboard focus (a trusted click, then DOM focus on the card).
    const cardSelector = `document.querySelector('.asset-card[data-asset-id="${ids[0]}"]')`;
    await clickCenter(cdp, cardSelector, { label: "click the first card" });
    await waitForCdp(cdp, `document.querySelector('.asset-card.asset-selected')?.getAttribute('data-asset-id') === '${ids[0]}'`, "the first card selected");
    await evaluate(`(() => { const card = ${cardSelector}; if (card) card.focus({ preventScroll: true }); })()`);
    await waitForCdp(cdp, `document.activeElement === ${cardSelector}`, "the card holds DOM focus");

    // 1) Delete (trusted key) opens the confirmation; the focus is on the main button.
    await pressDelete();
    await waitForValue(`Boolean(document.querySelector('[role="alertdialog"]'))`, "the move-to-Trash confirmation");
    await waitForValue(`document.activeElement?.textContent?.trim() === '移到回收站'`, "the focus on the 移到回收站 button");
    const atOpen = await focusState();
    // The button is the one that holds the focus ...
    if (atOpen?.label !== "移到回收站" || atOpen.focus !== true) {
      throw new Error(`the 移到回收站 button does not hold the focus when the dialog opens: ${JSON.stringify(atOpen)}`);
    }
    // ... and nothing is drawn around it (a page that does not have the focus
    // would match nothing, so the check above asks for :focus first).
    if (atOpen.pageFocused !== true) throw new Error(`the page has no focus, the check would say nothing: ${JSON.stringify(atOpen)}`);
    if (atOpen.focusVisible !== false || atOpen.outlineStyle !== "none") {
      throw new Error(`the dialog opens with a focus ring on 移到回收站: ${JSON.stringify(atOpen)}`);
    }

    // 2) Tab (trusted key): the focus moves and the ring is drawn.
    await pressTab();
    await waitForValue(`document.activeElement?.textContent?.trim() !== '移到回收站'`, "the focus moved off 移到回收站");
    const afterTab = await focusState();
    if (afterTab?.focus !== true || afterTab.focusVisible !== true || afterTab.outlineStyle !== "solid" || afterTab.outlineWidth === "0px") {
      throw new Error(`after Tab the focused control shows no focus ring: ${JSON.stringify(afterTab)}`);
    }
    // The dialog is still the one that was opened, with the controls the keyboard walks through.
    const controls = await evaluate(`${dialogButtons}.map((el) => (el.textContent || el.type || '').trim())`);
    if (!controls.includes("移到回收站") || !controls.includes("取消")) {
      throw new Error(`the confirmation lost its controls: ${JSON.stringify(controls)}`);
    }

    // 3) Shift+Tab back onto 移到回收站 keeps the ring (the keyboard is in use).
    let backOnTrashButton = false;
    for (let step = 0; step < controls.length && !backOnTrashButton; step += 1) {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      backOnTrashButton = await evaluate(`document.activeElement?.textContent?.trim() === '移到回收站'`);
    }
    const backState = backOnTrashButton ? await focusState() : null;
    if (!backState || backState.focusVisible !== true || backState.outlineStyle !== "solid") {
      throw new Error(`back on 移到回收站 with the keyboard the ring is missing: ${JSON.stringify({ backOnTrashButton, backState })}`);
    }

    // The dialog closes without moving anything to the Trash.
    await key("Escape", "Escape", 27);
    await waitForValue(`!document.querySelector('[role="alertdialog"]')`, "the confirmation closed");
    return { atOpen, afterTab, backState };
  });
}
