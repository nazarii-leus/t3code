import type { ContextMenuItem } from "@t3tools/contracts";
import { msg } from "gt-react";
import type { MouseEvent } from "react";

import { contextMenuSourceOf } from "../../../contextMenuSource";
import { writeTextToClipboard } from "../../../hooks/useCopyToClipboard";
import { m } from "../../../i18n/messages";
import { isEditableFocused } from "../../../lib/editableFocus";
import { readLocalApi } from "../../../localApi";
import { toastManager } from "../../ui/toast";

/** Opens a row's ⋯ items as its right-click menu; a text field keeps its own menu. */
export function openRowContextMenu<T extends string>(
  event: MouseEvent,
  items: readonly ContextMenuItem<T>[],
  run: (id: T) => void,
) {
  const api = readLocalApi();
  if (!api || items.length === 0 || isEditableFocused(event.target)) return;
  event.preventDefault();
  api.contextMenu
    .show(items, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event))
    .then(
      (id) => {
        if (id) run(id);
      },
      () => toastManager.add({ type: "error", title: m(msg("Couldn't open the menu.")) }),
    );
}

/** Copies `value` and says whether it worked. */
export async function copyWithToast(value: string, copiedTitle: string) {
  const copied = await writeTextToClipboard(value).catch(() => false);
  toastManager.add(
    copied
      ? { type: "success", title: copiedTitle }
      : { type: "error", title: m(msg("Couldn't copy to the clipboard.")) },
  );
}
