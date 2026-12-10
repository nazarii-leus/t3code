import {
  SIDEBAR_FOLDER_CONTEXT_MAX_CHARS,
  sidebarFolderContexts,
  type SidebarFolderEntry,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";

/**
 * Edits what every thread in a folder and its subfolders is told about it. The contexts of the
 * folders above show first, as the threads read them; this folder's own text follows.
 */
export function FolderContextDialog(props: {
  readonly path: string;
  readonly layout: ReadonlyArray<SidebarFolderEntry>;
  /** The folder was renamed or removed while the dialog was open. */
  readonly gone: boolean;
  /** The title of the thread whose agent wrote the context, when the app has it. */
  readonly authorTitle: string | null;
  readonly onSave: (text: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const own = props.layout.find((entry) => entry.path === props.path);
  const [text, setText] = useState(own?.context ?? "");
  const inherited = sidebarFolderContexts(props.layout, props.path).filter(
    (context) => context.path !== props.path,
  );
  const label = (path: string) => path.replaceAll("/", " / ");
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Context of ${{ folder: label(props.path) }}`}</DialogTitle>
          <DialogDescription>
            <T>
              Every thread in this folder and its subfolders is told this, after the context of the
              folders above.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {inherited.map((context) => (
            <p key={context.path} className="mb-2 text-muted-foreground text-sm">
              <span className="font-medium">{label(context.path)}: </span>
              {context.text}
            </p>
          ))}
          {own?.contextBy === undefined ? null : (
            <p className="mb-2 text-muted-foreground text-xs">
              {gt`Written by the agent in thread ${{ thread: props.authorTitle ?? own.contextBy }}. Saving makes it yours.`}
            </p>
          )}
          <Textarea
            aria-label={gt`Folder context`}
            value={text}
            maxLength={SIDEBAR_FOLDER_CONTEXT_MAX_CHARS}
            rows={6}
            onChange={(event) => setText(event.target.value)}
          />
          <p className="mt-1 text-right text-muted-foreground text-xs">
            {`${text.length} / ${SIDEBAR_FOLDER_CONTEXT_MAX_CHARS}`}
          </p>
          {props.gone ? (
            <p role="alert" className="mt-2 text-destructive-foreground text-sm">
              <T>
                This folder was renamed or removed meanwhile. Copy your text, then open the folder's
                new place.
              </T>
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" size="sm" onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={props.gone}
            onClick={() => {
              props.onSave(text);
              props.onClose();
            }}
          >
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
