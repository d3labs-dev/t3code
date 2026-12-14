import { T, useGT } from "gt-react";
import { ListTreeIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

export type BotGroupRequest =
  | { readonly kind: "add" }
  | { readonly kind: "rename"; readonly name: string };

export function BotGroupDialog(props: {
  readonly request: BotGroupRequest;
  readonly onSubmit: (name: string) => Promise<unknown>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { request } = props;
  const [name, setName] = useState(request.kind === "rename" ? request.name : "");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy || !name.trim()) return;
    setBusy(true);
    await props.onSubmit(name.trim());
    props.onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <ListTreeIcon className="size-4" />
                {request.kind === "rename" ? gt`Rename group` : gt`New group`}
              </span>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              aria-label={gt`Group name`}
              dir="auto"
              autoFocus
              placeholder={gt`Group name`}
              value={name}
              maxLength={80}
              onChange={(event) => setName(event.target.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy || !name.trim()}>
              {request.kind === "rename" ? gt`Save` : gt`Create group`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
