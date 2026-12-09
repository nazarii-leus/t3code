import type { FolderContextRecord } from "@t3tools/contracts";
import { FolderIcon } from "lucide-react";
import { useGT } from "gt-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Inline chip for a mentioned sidebar folder, in the composer and in sent messages. */
export function FolderContextChip(props: {
  record: Pick<FolderContextRecord, "label">;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind="folder"
          tabIndex={0}
          aria-label={gt`Folder, ${{ label: props.record.label }}`}
          data-markdown-copy={props.copyMarkdown}
        >
          <FolderIcon />
          <ContextChipLabel>{props.record.label}</ContextChipLabel>
        </ContextChip>
      }
      label={gt`Sidebar folder`}
    />
  );
}
